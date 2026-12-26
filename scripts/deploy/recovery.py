#!/usr/bin/env python3
"""Back up a single-host ClickSec install, and put it back in place or on a new host."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
import re
import shutil
import signal
import stat
from pathlib import Path
import sys
import time

# A packaged install refuses its own folder when it finds a file there that it does not know.
sys.dont_write_bytecode = True

import recovery_database
import recovery_events
from recovery_docker import Deployment
from recovery_manifest import folder_sources, same_configuration, sha256, validate_backup, version_for, volume_names
from recovery_status import BackupStatus

README = """ClickSec backup. Everything here is private.

SECRET: anyone who has these can sign in as ClickSec, read its stored passwords or
pose as one of its collectors.
  configuration-*, deployment.json, manifest.json   settings, with passwords and tokens
  the volumes of the app (encryption keys), the database (accounts and tokens) and
  the collectors (identities and undelivered logs)
CONFIDENTIAL: the volumes of ClickHouse and RustFS hold your logs.

manifest.json says which volume is in which file. Keep all files together, on another
machine, and send them only over an encrypted connection.
To check or restore: docs/clicksec/recovery-operations.md
"""


def log(message):
    print('[recovery] ' + message, file=sys.stderr, flush=True)


def name_skipped(skipped):
    for item in skipped:
        log('NOT INCLUDED: the container ' + item['name'] + (', which runs' if item['running'] else ', which is stopped')
            + '. It has the labels of this install from its image, but Compose did not make it')


@contextmanager
def lock(project, only_look=False):
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', project):
        raise ValueError('invalid Compose project name')
    # Docker projects are host-wide, even when invoked from different checkouts.
    path = Path('/tmp') / ('clicksec-recovery-' + project + '.lock')
    try:
        fd = os.open(path, (0 if only_look else os.O_CREAT) | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    except FileNotFoundError:
        yield  # Only looking, and there was no backup since this machine started.
        return
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError('recovery lock must be a regular file')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('another backup or restore of this install is running') from None
        yield
    finally:
        os.close(fd)


def restore(deployment, root, check=False):
    manifest = validate_backup(root)
    deployment.check_helper()
    current = deployment.describe()
    required_configuration = {str(path) for path in deployment.configuration_files(current)}
    if not required_configuration <= manifest['configuration_files'].keys():
        raise ValueError('backup omits original deployment configuration or installation identity')
    for path in required_configuration:
        name = manifest['configuration_files'][path]
        if manifest['files'].get(name) != deployment.configuration_sha256(Path(path)):
            raise ValueError('backup protected configuration differs from original installation')
    if not same_configuration(manifest['deployment'], current):
        raise ValueError('deployment configuration/image/identity differs from backup; '
                         'recover the original protected configuration and images first')
    services = list(current['services'])
    deployment.check_volume_users(manifest['volumes'], services)
    if check:
        log('preflight passed; no services stopped or data changed')
        return
    log('preflight passed; stopping all deployment writers')
    # No swallowed failure and no automatic restart of a partly restored set.
    # Preserve the backup and leave services stopped if any overwrite fails.
    deployment.stop(services)
    deployment.assert_stopped(services)
    deployment.check_volume_users(manifest['volumes'], [])
    for volume, name in manifest['volumes'].items():
        log('restoring volume ' + volume)
        deployment.extract_volume(volume, root / name)
    deployment.start(manifest['deployment']['running'])
    log('restore complete; verify advancing ingestion and agent check-ins')


class Progress:
    """Name the current step, and remember how long each one took."""

    def __init__(self):
        self.step, self.seconds, self.since = None, {}, None

    def start(self, step):
        self.stop()
        self.step, self.since = step, time.monotonic()
        log(step)

    def stop(self):
        if self.since is not None:
            self.seconds[self.step] = round(time.monotonic() - self.since, 1)
            self.since = None


def record_contents(deployment, state):
    """Count and hash everything while nothing can change it."""
    if not {recovery_database.SERVICE, recovery_events.SERVICE} <= set(state['running']):
        log('the databases were not running, so their contents are not recorded')
        return {'database': None, 'events': None}, []
    environment = deployment.service_environment(state, 'app')
    recovery_database.hold_expiry(deployment.execute_beside, environment)
    database = recovery_database.contents(deployment.execute_beside, environment)
    keys = {row['keyId'] for row in recovery_database.stored_secrets(
        deployment.execute_beside, environment)}
    recovery_events.stop_merges(deployment.execute)
    return {'database': database, 'events': recovery_events.contents(deployment.execute)}, sorted(keys)


def backup(deployment, output, progress=None):
    progress = progress or Progress()
    progress.start('checking the install')
    deployment.check_helper()
    state = deployment.describe()
    name_skipped(deployment.skipped)
    volumes = sorted(volume_names(state))
    services = list(state['services'])
    deployment.check_volume_users(volumes, services)
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    final = output / ('clicksec-' + stamp)
    # The name changes only when the backup is complete and checked.
    root = output / (final.name + '.partial')
    root.mkdir(parents=True, mode=0o700)
    try:
        copy_everything(deployment, root, state, volumes, services, stamp, progress)
        progress.start('checking the backup for damage')
        validate_backup(root)
        root.rename(final)
    except BaseException:
        # An unfinished copy holds secrets and fills the disk, and is no use.
        shutil.rmtree(root, ignore_errors=True)
        raise
    progress.stop()
    log('backup verified: ' + str(final))
    return final


def copy_everything(deployment, root, state, volumes, services, stamp, progress):
    manifest = {'version': version_for(3, state), 'created': stamp, 'deployment': state,
                'not_included': list(deployment.skipped),
                'images': deployment.images(state),
                'volumes': {}, 'volume_bytes': {}, 'configuration_files': {},
                'configuration_access': {}, 'files': {}}
    # A tenth more, because logs keep coming until ClickSec stops, and the live
    # install may use the same disk.
    needed = sum(deployment.volume_bytes(volume) for volume in volumes) * 11 // 10
    free = shutil.disk_usage(root).free
    if free < needed:
        raise ValueError('not enough free space for the backup: it needs '
                         + str(needed // 2**20 + 1) + ' MB and there is ' + str(free // 2**20)
                         + ' MB. Nothing was stopped')
    # Configuration contains credentials. Keep the whole set private, copy it
    # off-guest through an encrypted transport, and never paste it into reports.
    paths = deployment.configuration_files(state)
    recorded_hashes = {}
    configuration_aliases = {}
    folders = {Path(source).resolve() for source in folder_sources(state)}
    for service in state['services'].values():
        for mount in service['mounts']:
            if mount['Type'] != 'bind' or 'sha256' not in mount:
                continue
            path = Path(mount['Source']).resolve()
            if str(path) != mount['Source']:
                previous_target = configuration_aliases.setdefault(mount['Source'], str(path))
                if previous_target != str(path):
                    raise ValueError('configuration alias changed while recording deployment')
            previous = recorded_hashes.setdefault(path, mount['sha256'])
            if previous != mount['sha256']:
                raise ValueError('deployment records conflicting configuration hashes')
            paths.add(path)
    if configuration_aliases:
        # Preserve the original Docker source identity while recording the copy
        # target. Off-guest validation must not resolve paths on another host.
        manifest['configuration_aliases'] = configuration_aliases
    for index, path in enumerate(sorted(paths)):
        name = 'configuration-' + str(index)
        expected_hash = recorded_hashes.get(path)
        if expected_hash is None:
            expected_hash = deployment.configuration_sha256(path)
        destination = root / name
        if path in folders:
            destination.write_bytes(deployment.read_folder(path))
        else:
            deployment.copy_configuration(path, destination)
        if sha256(destination) != expected_hash:
            raise ValueError('configuration changed while it was copied: ' + str(path))
        manifest['configuration_files'][str(path)] = name
        access = path.stat()
        manifest['configuration_access'][str(path)] = [
            stat.S_IMODE(access.st_mode), access.st_uid, access.st_gid]
    (root / 'deployment.json').write_text(json.dumps(state, indent=2) + '\n')
    databases = {recovery_database.SERVICE, recovery_events.SERVICE}
    progress.start('stopping ClickSec')
    try:
        deployment.stop([service for service in services if service not in databases])
        progress.start('counting and hashing the contents')
        manifest['contents'], manifest['secret_key_ids'] = record_contents(deployment, state)
        progress.start('stopping the databases')
        deployment.stop(services)
        deployment.assert_stopped(services)
        deployment.check_volume_users(volumes, [])
        progress.start('copying the volumes')
        for index, volume in enumerate(volumes):
            name = 'volume-' + str(index) + '.tar.gz'
            log('backing up volume ' + volume)
            manifest['volume_bytes'][volume] = deployment.archive_volume(volume, root / name)
            manifest['volumes'][volume] = name
        progress.start('starting ClickSec again')
    except BaseException as error:
        # Starting ClickSec can fail too, and would hide this first error.
        log('stopped at "' + progress.step + '": ' + (str(error) or type(error).__name__))
        for line in deployment.killed_services():
            log(line)
        # Databases that were not stopped yet would never clean up again.
        recovery_events.start_merges(deployment.execute)
        try:
            recovery_database.hold_expiry(
                deployment.execute_beside, deployment.service_environment(state, 'app'), hold=False)
        except (RuntimeError, ValueError):
            pass  # A stopped database needs nothing.
        raise
    finally:
        # Also recover services when only some stop/copy operations succeeded.
        # Failure to restart propagates: never report a successful recovery.
        deployment.start(state['running'])
    progress.start('hashing the backup')
    for path in root.iterdir():
        manifest['files'][path.name] = sha256(path)
    manifest['seconds'] = dict(progress.seconds)
    (root / 'README.txt').write_text(README)
    (root / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')


def backup_with_status(deployment, output, status, before=None, after=None):
    progress = Progress()
    status.running()
    try:
        if before:
            before(progress)
        root = backup(deployment, output, progress)
        size = sum(path.stat().st_size for path in root.iterdir())
        if after:
            after(root, progress)
            progress.stop()
    except BaseException:
        try:
            status.failed(progress.step)
        except OSError:
            # The status file may be on the disk that is full. Keep the real error.
            log('the status file could not be updated either')
        raise
    status.ok(size, {'notIncluded': [item['name'] for item in deployment.skipped]} if deployment else None)
    log('size ' + str(size // 2**20) + ' MB; seconds for each step: ' + json.dumps(progress.seconds))
    return root


def stop_on_signal(_number, _frame):
    raise KeyboardInterrupt


def main():
    os.umask(0o077)
    # A plain kill must also start the services again and update the status file.
    signal.signal(signal.SIGTERM, stop_on_signal)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation', required=True)
    save = commands.add_parser('backup', help='make a complete backup')
    save.add_argument('directory', type=Path, nargs='?',
                      default=os.environ.get('CLICKSEC_BACKUP_DIRECTORY'),
                      help='where backups go (default: CLICKSEC_BACKUP_DIRECTORY)')
    back = commands.add_parser('restore', help='put a backup back')
    back.add_argument('directory', metavar='FOLDER_OR_MACHINE',
                      help='a backup folder, or with --key where the encrypted copies are: '
                           'a folder or restore@backups.example.com')
    back.add_argument('--key', metavar='FILE',
                      help='with --new-host: file with the private key that opens the encrypted '
                           'copies, or - for standard input. Never the key itself')
    back.add_argument('--copy', default='last', metavar='NAME',
                      help='with --key: which copy to use (default: the newest)')
    back.add_argument('--check', action='store_true', help='check only; change nothing')
    back.add_argument('--new-host', type=Path, metavar='FOLDER',
                      help='build a new install in this folder instead of overwriting one')
    back.add_argument('--isolated', action='store_true',
                      help='with --new-host: no published ports and no way out of its network')
    back.add_argument('--publish', action='append', default=[], metavar='SERVICE:PORT=IP:PORT',
                      help='with --new-host: publish only these ports')
    back.add_argument('--address', help='with --new-host: the web address people will use')
    back.add_argument('--discard-unfinished', action='store_true',
                      help='with --new-host: first remove what an unfinished restore left here')
    args = parser.parse_args()
    if args.operation == 'backup':
        if args.directory is None:
            parser.error('give a folder or set CLICKSEC_BACKUP_DIRECTORY')
        output = Path(args.directory).resolve()
        status = BackupStatus(os.environ.get('CLICKSEC_BACKUP_STATUS_FILE')
                              or output / 'status' / 'backup-status.json')
        deployment = Deployment()
        with lock(deployment.project):
            print(backup_with_status(deployment, output, status))
    elif args.new_host:
        from recovery_copy import read_key
        from recovery_new_host import restore_new_host
        key = read_key(args.key) if args.key else None
        project = os.environ.get('CLICKSEC_PROJECT', 'clicksec')
        with lock(project):
            source = args.directory if key else Path(args.directory).resolve()
            restore_new_host(source, args.new_host.resolve(), project,
                             isolated=args.isolated, publish=args.publish, address=args.address,
                             discard=args.discard_unfinished, check=args.check,
                             key=key, name=args.copy)
    else:
        if args.isolated or args.publish or args.address or args.discard_unfinished or args.key:
            parser.error('these options need --new-host')
        deployment = Deployment()
        with lock(deployment.project):
            restore(deployment, Path(args.directory).resolve(), args.check)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        log('FAILED: stopped before it was finished')
        sys.exit(1)
    except (ValueError, RuntimeError, OSError, KeyError) as error:
        log('FAILED: ' + str(error))
        sys.exit(1)
