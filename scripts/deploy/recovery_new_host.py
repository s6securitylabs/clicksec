"""Build a ClickSec install from a backup on a machine that does not have one."""
import copy
import json
import os
from pathlib import Path
import re
import shutil
import socket
import tempfile
import uuid

import recovery_database
import recovery_events
from recovery import Progress, log, name_skipped
from recovery_copy import SETTINGS, EncryptedCopy, temporary_settings
from recovery_docker import Deployment, image_identity
from recovery_manifest import folder_entries, folder_sources, read_json, validate_backup

LABEL = 'org.clicksec.restore'
STATE = 'restore.json'
COMPOSE = 'docker-compose.restored.json'
VERIFY = 'docker-compose.verify.json'
NO_MERGES = 'no-merges.xml'

# Runs as root in a helper, because the files can belong to any user. Owner and mode come last,
# from the inside out, so that a closed folder does not stand in the way.
WRITE_FOLDER = '''
const fs = require('fs'), path = require('path');
const { name, entries } = JSON.parse(fs.readFileSync(0, 'utf8'));
const at = entry => path.join('/target', name, entry.path);
for (const entry of entries)
  if (entry.data === undefined) fs.mkdirSync(at(entry), { mode: 0o700 });
  else fs.writeFileSync(at(entry), Buffer.from(entry.data, 'base64'), { mode: 0o600, flag: 'wx' });
for (const entry of entries.reverse()) {
  fs.chownSync(at(entry), entry.uid, entry.gid);
  fs.chmodSync(at(entry), entry.mode);
}
'''


class NewHost(Deployment):
    """The same Docker adapter, for an install that is still being built."""

    def __init__(self, project, target, compose_file=COMPOSE):
        self.project = project
        self.target = target
        self.helper = None
        self.ids = {}
        self.use(compose_file)

    def use(self, name):
        self.files = [self.target / name]
        self.compose = ['compose', '--env-file', '/dev/null', '-p', self.project,
                        '-f', str(self.files[0])]

    def find_ids(self):
        self.ids = {item['Config']['Labels']['com.docker.compose.service']: item['Id']
                    for item in self.containers()}

    def remove_target(self):
        """Remove the folder of this install, also when settings in it belong to other users."""
        try:
            shutil.rmtree(self.target)
        except FileNotFoundError:
            pass
        except PermissionError:
            self.docker(['run', '--rm', '--network', 'none', '--read-only', '--user', '0:0', '--memory', '64m',
                         '--mount', 'type=bind,src=' + str(self.target) + ',dst=/target',
                         '--entrypoint', 'rm', self.helper, '-rf', '/target/settings'])
            shutil.rmtree(self.target)

    def owned(self, kind, label):
        command = {'container': ['ps', '-aq', '--no-trunc'], 'volume': ['volume', 'ls', '-q'],
                   'network': ['network', 'ls', '-q']}[kind]
        return self.docker([*command, '--filter', 'label=' + label]).decode().split()

    def up(self, services, dependencies=True, healthy=True):
        self.docker([*self.compose, 'up', '-d', '--no-build', '--pull', 'never',
                     *([] if dependencies else ['--no-deps']), *services])
        self.find_ids()
        if healthy:
            self.wait_healthy(services)


def choose_images(host, manifest):
    """Find each recorded image here, or say exactly which release is missing."""
    chosen = {}
    for service, wanted in manifest['images'].items():
        found = None
        for name in (wanted['id'], wanted['reference']):
            try:
                found = image_identity(json.loads(host.docker(['image', 'inspect', name]))[0])
            except RuntimeError:
                continue
            if found['layers'] == wanted['layers']:
                chosen[service] = found['id']
                break
        else:
            here = ('this host has ' + (found['version'] or 'another version') + ' '
                    + found['revision'][:8] if found else 'this host does not have it')
            raise ValueError('wrong release for ' + service + ': the backup needs '
                             + wanted['reference'] + ' ' + wanted['version'] + ' '
                             + wanted['revision'][:8] + ', ' + here
                             + '. Load the images of that release first')
    return chosen


def parse_publish(items):
    result = {}
    for item in items:
        try:
            inside, outside = item.split('=')
            service, port = inside.split(':')
            address, published = outside.rsplit(':', 1)
            entry = {'mode': 'ingress', 'target': int(port), 'published': str(int(published)),
                     'host_ip': address.strip('[]'), 'protocol': 'tcp'}
        except ValueError:
            raise ValueError('--publish must look like app:8080=127.0.0.1:18080') from None
        result.setdefault(service, []).append(entry)
    return result


def build_definition(manifest, project, target, images, restore_id,
                     isolated=False, publish=None, address=None):
    """Turn the recorded settings into a Compose file that needs nothing else.

    Returns the definition, {original volume: new volume, its key and options},
    and {original settings file: new path}.
    """
    saved = manifest['deployment']
    recorded = copy.deepcopy(saved['compose'])
    aliases = manifest.get('configuration_aliases', {})
    settings = {}

    def settings_file(source):
        if source == '/dev/null':
            return source
        original = aliases.get(source, source)
        if original not in manifest['configuration_files']:
            raise ValueError('the backup does not hold a settings file that a service needs')
        settings[original] = target / 'settings' / (
            manifest['configuration_files'][original] + '-' + Path(original).name)
        return str(settings[original])

    keys = {value.get('name', key): key for key, value in recorded.get('volumes', {}).items()}
    volumes = {}

    def new_volume(name, service, index):
        key = keys.get(name) or 'restored_' + service.replace('-', '_') + '_' + str(index)
        options = recorded.get('volumes', {}).get(key) or {}
        volumes[name] = {'name': project + '_' + key, 'key': key, 'driver': options.get('driver'),
                         'driver_opts': options.get('driver_opts') or {}}
        return key

    services = {}
    for name, record in saved['services'].items():
        service = recorded['services'][name]
        for unused in ('build', 'profiles', 'container_name'):
            service.pop(unused, None)
        service.update(image=images[name], pull_policy='never')
        service['labels'] = {**(service.get('labels') or {}), LABEL: restore_id}
        # What the containers really used is the authority, so that a volume
        # without a name in the original settings is not forgotten.
        secret_targets = {'/run/secrets/' + (item.get('target') or item['source'])
                          for item in service.get('secrets') or []}
        kept = [mount for mount in service.get('volumes') or [] if mount['type'] == 'tmpfs']
        for index, mount in enumerate(record['mounts']):
            if mount['Type'] == 'volume':
                kept.append({'type': 'volume', 'source': new_volume(mount['Name'], name, index),
                             'target': mount['Destination'], 'read_only': not mount['RW']})
            elif mount['Type'] == 'bind' and mount['Destination'] not in secret_targets:
                kept.append({'type': 'bind', 'source': settings_file(mount['Source']),
                             'target': mount['Destination'], 'read_only': not mount['RW']})
        service['volumes'] = kept
        if service.get('depends_on'):
            service['depends_on'] = {key: value for key, value in service['depends_on'].items()
                                     if key in saved['services']}
        if isolated:
            service.pop('ports', None)
        elif publish:
            service['ports'] = publish.get(name, [])
        services[name] = service
    if isolated and publish:
        raise ValueError('--isolated and --publish cannot be used together')
    if set(publish or {}) - set(services):
        raise ValueError('--publish names a service that is not in the backup')
    if address:
        services['app'].setdefault('environment', {})['FRONTEND_URL'] = address

    networks = {}
    for key, value in (recorded.get('networks') or {}).items():
        value = {k: v for k, v in (value or {}).items() if k not in ('name', 'external')}
        networks[key] = {**value, 'name': project + '_' + key,
                         **({'internal': True} if isolated else {})}
    definition = {'name': project, 'services': services, 'networks': networks,
                  'volumes': {value['key']: {'name': value['name']} for value in volumes.values()}}
    for kind in ('secrets', 'configs'):
        used = {item['source'] for service in services.values() for item in service.get(kind) or []}
        entries = {key: value for key, value in (recorded.get(kind) or {}).items() if key in used}
        for value in entries.values():
            value.pop('name', None)
            if 'file' in value:
                value['file'] = settings_file(value['file'])
        if entries:
            definition[kind] = entries
    return definition, volumes, settings


def write_json(path, value):
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(value, indent=2) + '\n')
    temporary.chmod(0o600)
    temporary.replace(path)


def discard_unfinished(host):
    path = host.target / STATE
    if not path.is_file():
        raise ValueError('no unfinished restore was found in this folder')
    state = read_json(path)
    if state['state'] == 'complete' or state['project'] != host.project:
        raise ValueError('this folder holds a finished install or another project; nothing removed')
    label = LABEL + '=' + state['restoreId']
    log('removing what the unfinished restore left behind')
    for kind, command in (('container', ['rm', '-f', '-v']), ('volume', ['volume', 'rm'])):
        found = host.owned(kind, label)
        if found:
            host.docker([*command, *found])
    # Compose made the networks. The project was empty when that restore began.
    if not host.owned('container', 'com.docker.compose.project=' + host.project):
        found = host.owned('network', 'com.docker.compose.project=' + host.project)
        if found:
            host.docker(['network', 'rm', *found])
    host.remove_target()


def refuse_existing(host, volumes):
    project = 'com.docker.compose.project=' + host.project
    names = set(host.docker(['volume', 'ls', '-q']).decode().split())
    if (any(host.owned(kind, project) for kind in ('container', 'volume', 'network'))
            or names & {value['name'] for value in volumes.values()}):
        raise ValueError('project ' + host.project + ' already has containers, volumes or networks '
                         'here; nothing was changed. If an earlier restore stopped half-way, add '
                         '--discard-unfinished')
    if host.target.exists() and (not host.target.is_dir() or any(host.target.iterdir())):
        raise ValueError('the target folder is not empty; nothing was changed')


def check_ports(definition):
    for name, service in definition['services'].items():
        for port in service.get('ports') or []:
            address = port.get('host_ip') or '0.0.0.0'
            family = socket.AF_INET6 if ':' in address else socket.AF_INET
            kind = socket.SOCK_DGRAM if port.get('protocol') == 'udp' else socket.SOCK_STREAM
            with socket.socket(family, kind) as probe:
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                try:
                    probe.bind((address, int(port['published'])))
                except OSError as error:
                    raise ValueError('port ' + str(port['published']) + ' for ' + name
                                     + ' cannot be used here (' + error.strerror
                                     + '); choose ports with --publish') from None


def check_memory(services):
    """The restored install keeps the memory settings of the original. Say it if this host has less."""
    allowed = 0
    for service in services:
        command = service.get('command') or []
        limit = service.get('mem_limit') or (((service.get('deploy') or {}).get('resources') or {})
                                             .get('limits') or {}).get('memory')
        if str(limit).isdigit():  # Compose writes down bytes.
            allowed += int(limit)
        elif '--wiredTigerCacheSizeGB' in command:
            allowed += int(float(command[command.index('--wiredTigerCacheSizeGB') + 1]) * 2**30)
    try:
        free = int(re.search(r'MemAvailable:\s+(\d+)', Path('/proc/meminfo').read_text())[1]) * 1024
    except (OSError, TypeError):
        return
    if free < allowed:
        log('CAREFUL: with the settings of the original, its services may use ' + str(allowed // 2**20)
            + ' MB of memory or more, and only ' + str(free // 2**20)
            + ' MB are available here. One of them may be killed')


def check_space(host, manifest):
    needed = sum(manifest['volume_bytes'].values())
    # A tenth more, because ClickHouse needs room to work.
    if host.free_volume_bytes() < needed * 1.1:
        raise ValueError('not enough free space for Docker volumes: this restore needs '
                         + str(int(needed * 1.1) // 2**20 + 1) + ' MB')


def copy_settings(host, root, manifest, settings):
    (host.target / 'settings').mkdir(mode=0o700)
    originals = host.target / 'original-settings'
    originals.mkdir(mode=0o700)
    aliases = manifest.get('configuration_aliases', {})
    folders = {aliases.get(source, source) for source in folder_sources(manifest['deployment'])}
    for original, name in manifest['configuration_files'].items():
        if original not in folders:  # A folder is only in settings/, as files.
            shutil.copyfile(root / name, originals / (name + '-' + Path(original).name))
    write_json(originals / 'original-paths.json', manifest['configuration_files'])
    for original, path in settings.items():
        if original in folders:
            entries = folder_entries((root / manifest['configuration_files'][original]).read_bytes())
            host.docker(['run', '--rm', '-i', '--network', 'none', '--read-only', '--user', '0:0', '--memory', '128m',
                         '--mount', 'type=bind,src=' + str(path.parent) + ',dst=/target',
                         '--entrypoint', 'node', host.helper, '-e', WRITE_FOLDER],
                        input=json.dumps({'name': path.name, 'entries': entries}).encode())
            continue
        shutil.copyfile(root / manifest['configuration_files'][original], path)
        mode, uid, gid = manifest['configuration_access'][original]
        path.chmod(mode)
        if (uid, gid) != (os.getuid(), os.getgid()) and not mode & 0o004:
            # A service that runs as this user must still be able to read it.
            host.docker(['run', '--rm', '--network', 'none', '--read-only', '--user', '0:0',
                         '--memory', '64m', '--entrypoint', 'chown',
                         '--mount', 'type=bind,src=' + str(path) + ',dst=/file',
                         host.helper, str(uid) + ':' + str(gid), '/file'])


def as_it_was(definition, target):
    """The same install, but with databases that leave old and expired records alone."""
    checking = copy.deepcopy(definition)
    database = checking['services'][recovery_database.SERVICE]
    database['command'] = recovery_database.without_expiry(database.get('command'))
    events = checking['services'][recovery_events.SERVICE]
    events['volumes'] = [*(events.get('volumes') or []), {
        'type': 'bind', 'source': str(target / NO_MERGES),
        'target': recovery_events.NO_MERGES_PATH, 'read_only': True}]
    return checking


def compare(recorded, found):
    """Return one line for each difference, without any values."""
    lines = []
    for name in sorted(set(recorded) | set(found)):
        before, after = recorded.get(name), found.get(name)
        if before == after:
            continue
        if before is None or after is None:
            lines.append(name + (' is extra' if before is None else ' is missing'))
        elif before.get('rows') != after.get('rows'):
            lines.append(name + ' has ' + str(after.get('rows')) + ' rows, not ' + str(before.get('rows')))
        else:
            lines.append(name + ' has the same number of rows but different contents')
    return lines


def verify_contents(host, manifest):
    contents = manifest['contents']
    if contents['database'] is None:
        log('the backup has no record of its contents to compare with')
        return None
    environment = host.service_environment(manifest['deployment'], 'app')
    result = {
        'database': compare(contents['database'],
                            recovery_database.contents(host.execute_beside, environment)),
        'events': compare(contents['events'], recovery_events.contents(host.execute)),
    }
    for line in result['database'] + result['events']:
        log('DIFFERENT: ' + line)
    return result


def restore_new_host(root, target, project, isolated=False, publish=(), address=None,
                     discard=False, check=False, key=None, name='last'):
    """Rebuild an install from a backup folder, or with a private key from encrypted pieces."""
    host = NewHost(project, target)
    if key is None:
        return build(host, root, None, isolated, publish, address, discard, check)
    for old in sorted(Path(tempfile.gettempdir()).glob(SETTINGS + '*')):
        log('a restore that was killed left ' + str(old) + ' behind, with passwords in it. '
            'Remove it, unless another restore runs now')
    log('opening the copy')
    encrypted = EncryptedCopy(host, root, key, name)
    try:
        with temporary_settings() as folder:
            encrypted.save_settings(Path(folder))
            up_to = encrypted.manifest['logs']['complete_up_to']
            log('copy ' + encrypted.name + ' holds ' + (
                'all logs accepted before ' + up_to if up_to else
                'an unknown end of the logs, because a collector was behind'))
            return build(host, Path(folder), encrypted, isolated, publish, address, discard, check)
    finally:
        encrypted.close()


def build(host, root, encrypted, isolated, publish, address, discard, check):
    target, project = host.target, host.project
    progress = Progress()
    progress.start('checking the backup for damage')
    manifest = encrypted.manifest if encrypted else validate_backup(root)
    if manifest['version'] == 2:
        raise ValueError('this older backup lacks what a new host needs; make a new backup')
    if host.single_node(manifest['deployment']):
        raise ValueError('--new-host does not support the packaged single-node install')
    progress.start('checking this host')
    images = choose_images(host, manifest)
    host.helper = images['app']
    restore_id = uuid.uuid4().hex
    definition, volumes, settings = build_definition(
        manifest, project, target, images, restore_id, isolated, parse_publish(publish), address)
    if discard and not check:
        discard_unfinished(host)
    refuse_existing(host, volumes)
    check_ports(definition)
    check_space(host, manifest)
    check_memory([value for name, value in definition['services'].items()
                  if name in manifest['deployment']['running']])
    name_skipped(manifest.get('not_included', ()))
    if check:
        log('this backup can be restored here; nothing was changed')
        return None

    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    target.chmod(0o700)
    state = {'version': 1, 'state': 'copying', 'restoreId': restore_id, 'project': project,
             'backupCreated': manifest['created'], 'isolated': isolated, 'helper': host.helper}
    if encrypted:
        state.update(copy=encrypted.name, logsCompleteUpTo=manifest['logs']['complete_up_to'])

    def save(value):
        state.update(state=value, seconds=dict(progress.seconds))
        write_json(target / STATE, state)

    save('copying')
    try:
        progress.start('writing the settings')
        copy_settings(host, root, manifest, settings)
        write_json(target / COMPOSE, definition)
        # Counts and hashes only. The check reports them after the restore.
        write_json(target / 'original-contents.json', {
            'database': manifest['database']['contents'], 'events': manifest['events']['parts'],
        } if encrypted else manifest['contents'])
        (target / NO_MERGES).write_text(recovery_events.NO_MERGES)
        # ClickHouse reads it as its own user. The folder above it stays private.
        (target / NO_MERGES).chmod(0o644)
        write_json(target / VERIFY, as_it_was(definition, target))
        progress.start('copying the data')
        for original, volume in volumes.items():
            if not encrypted:
                log('restoring volume ' + volume['name'])
            options = [part for key, value in volume['driver_opts'].items()
                       for part in ('--opt', key + '=' + str(value))]
            if volume['driver']:
                options += ['--driver', volume['driver']]
            host.docker(['volume', 'create', *options, '--label', LABEL + '=' + restore_id,
                         '--label', 'com.docker.compose.project=' + project,
                         '--label', 'com.docker.compose.volume=' + volume['key'], volume['name']])
            if not encrypted:
                host.extract_volume(volume['name'], root / manifest['volumes'][original])
        if encrypted:
            encrypted.fill(volumes, progress)
        # Compare before the app starts, because it changes records at once.
        databases = [recovery_database.SERVICE, recovery_events.SERVICE]
        host.use(VERIFY)
        if encrypted:
            progress.start('loading the database')
            environment = host.service_environment(manifest['deployment'], 'app')
            host.up([recovery_database.SERVICE], dependencies=False, healthy=False)
            encrypted.load_database(
                environment, definition['services'][recovery_database.SERVICE].get('command'))
        progress.start('comparing the contents with the original')
        save('comparing')
        host.up(databases, dependencies=False)
        if encrypted:
            state['differences'] = encrypted.differences(environment, compare)
            for line in state['differences']['database'] + state['differences']['events']:
                log('DIFFERENT: ' + line)
        else:
            state['differences'] = verify_contents(host, manifest)
        host.stop(databases)
        if state['differences'] and any(state['differences'].values()):
            raise ValueError('the restored contents differ from the original; '
                             'ClickSec was not started')
        progress.start('starting ClickSec')
        save('starting')
        host.use(COMPOSE)
        host.up(manifest['deployment']['running'])
        progress.stop()
        (target / VERIFY).unlink()
        (target / NO_MERGES).unlink()
        save('complete')
    except BaseException:
        try:
            save('failed')
        except OSError:
            pass
        for line in host.killed_services():
            log(line)
        log('the restore did not finish. ClickSec is not ready for use. Correct the problem and '
            'run it again with --discard-unfinished')
        raise
    log('restore complete in ' + str(round(sum(progress.seconds.values()))) + ' seconds: '
        + json.dumps(progress.seconds))
    log('to manage it: docker compose -p ' + project + ' -f ' + str(target / COMPOSE) + ' ps')
    return state
