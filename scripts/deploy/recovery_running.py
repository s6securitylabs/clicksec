"""Back up ClickSec while it runs, straight to another machine.

Nothing is stopped and no copy is kept here. Everything leaves in encrypted
pieces. A piece that the other machine has already is not sent again.
"""
import base64
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import stat
import subprocess
import threading
import time

import recovery_database
import recovery_events
import recovery_queue
from recovery import Progress, log, name_skipped
from recovery_docker import NO_LOG, killed, refuse_at_once
from recovery_manifest import KEYSTORE, folder_sources, validate_deployment, version_for

VERSION = 4
HERE = Path(__file__).resolve().parent
# ClickHouse rewrites other characters than these in the name of a folder.
PREFIX = 'clicksec_backup_'
GB = 2**30
# Settings travel inside the list of a copy, and the other machine takes a list of 64 MB at most.
MOST_SETTINGS = 20 * 2**20
SPARE = 5 * GB  # What the other machine always keeps free, unless its command says otherwise.
RECIPIENT = re.compile(r'age1[0-9a-z]{58}')
SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20',
               '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4']
# Volumes with nothing that a new install needs. Any other volume is copied.
LEFT_OUT = {
    ('ch-server', '/var/log/clickhouse-server'): 'log files of ClickHouse',
    ('db', '/data/configdb'): 'empty in this kind of install',
    ('reference-mongo-init', '/data/db'): 'empty, used only for the first start',
    ('reference-mongo-init', '/data/configdb'): 'empty, used only for the first start',
}
QUEUES = '/var/lib/clicksec/queues/'
SUPPORTED = {'app', 'db', 'ch-server', 'rustfs', 'otel-collector', 'otel-collector-edge',
             'reference-mongo-init', 'clicksec-preview-runner', 'linux-agent-journald'}


class Stopped(RuntimeError):
    """The backup gave up on purpose, to protect the live install."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Settings:
    def __init__(self, environment=os.environ, problems=None):
        """Names all wrong settings at once. A given list gets them instead of an error."""
        given, problems = problems, [] if problems is None else problems

        def number(name, default):
            try:
                value = float(environment.get(name) or default)
            except ValueError:
                value = -1
            if not 0 < value < 100000:
                problems.append(name + ' must be a number above 0')
                return default
            return value
        self.to = environment.get('CLICKSEC_BACKUP_TO') or ''
        if not re.fullmatch(r'[A-Za-z0-9][\w.@-]*', self.to, re.ASCII):
            problems.append('CLICKSEC_BACKUP_TO must look like backup@backups.example.com')
        self.ssh = shlex.split(environment.get('CLICKSEC_BACKUP_SSH') or 'ssh')
        self.recipients = (environment.get('CLICKSEC_BACKUP_PUBLIC_KEY') or '').split()
        if not self.recipients or not all(RECIPIENT.fullmatch(key) for key in self.recipients):
            problems.append('CLICKSEC_BACKUP_PUBLIC_KEY must be an age public key (age1...)')
        self.min_free = int(number('CLICKSEC_BACKUP_MIN_FREE_GB', 10) * GB)
        self.max_extra = int(number('CLICKSEC_BACKUP_MAX_EXTRA_GB', 5) * GB)
        self.queue_wait = number('CLICKSEC_BACKUP_QUEUE_WAIT_SECONDS', 180)
        self.max_speed = number('CLICKSEC_BACKUP_MAX_MB_PER_SECOND', 10) * 2**20
        self.state = Path(environment.get('CLICKSEC_BACKUP_STATE') or '/var/lib/clicksec-backup')
        if problems and given is None:
            raise ValueError('; '.join(problems))

    def salt(self, only_look=False):
        """Names of pieces depend on it, and it depends on the public keys.

        So a change of keys sends everything once more, and no copy ever needs two private
        keys. The same happens if the file is lost.
        """
        path = self.state / 'piece-names.key'
        if not only_look:
            self.state.mkdir(parents=True, exist_ok=True)
            try:
                with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as file:
                    file.write(secrets.token_hex(32))
            except FileExistsError:
                pass
        elif not path.exists():
            return secrets.token_hex(32)  # The first copy makes it. Nothing is known by name yet.
        value = path.read_text().strip()
        if not re.fullmatch('[0-9a-f]{64}', value):
            raise ValueError('the file piece-names.key is damaged; remove it to send everything again')
        return hmac.new(value.encode(), ' '.join(sorted(set(self.recipients))).encode(), hashlib.sha256).hexdigest()


class Alarm:
    """Lets the disk guard stop the backup from another thread."""

    def __init__(self):
        self.reason = None
        self.processes = []

    def watch(self, process):
        self.processes.append(process)
        if self.reason:
            process.kill()
        return process

    def ring(self, code, message):
        if self.reason is None:
            self.reason = code, message
        for process in self.processes:
            process.kill()

    def check(self):
        if self.reason:
            raise Stopped(*self.reason)


class OtherMachine:
    """The receiving program on the other machine. It can add, and nothing else."""

    def __init__(self, settings, alarm):
        self.process = alarm.watch(subprocess.Popen(
            [*settings.ssh, *SSH_OPTIONS, settings.to, 'receive'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=True))
        self.known, self.sent_bytes, self.sent_pieces = {}, 0, 0
        self.max_speed, self.begin = settings.max_speed, time.monotonic()
        self.greeting = self.answer()
        self.write(json.dumps({'do': 'have'}).encode() + b'\n')
        while True:
            line = self.process.stdout.readline()
            if not line:
                self.fail()
            if line == b'\n':
                break
            name, checksum = line.decode('ascii').split()
            self.known[name] = checksum

    def fail(self):
        # What the other machine itself said, or else what SSH said.
        try:
            self.process.stdin.close()
        except OSError:
            pass
        said = self.process.stdout.readline()
        try:
            why = json.loads(said)['why']
        except (ValueError, KeyError, TypeError):
            why = None
        if why is None:
            try:
                self.process.wait(10)
            except subprocess.TimeoutExpired:
                self.process.kill()
            why = self.process.stderr.read().decode(errors='replace').strip()[-300:]
        raise RuntimeError('the other machine: ' + (why or 'the connection was lost'))

    def answer(self):
        line = self.process.stdout.readline()
        try:
            value = json.loads(line)
        except ValueError:
            value = None
        if not isinstance(value, dict):
            self.fail()
        if not value.get('ok'):
            raise RuntimeError('the other machine: ' + str(value.get('why'))[:300])
        return value

    def write(self, data):
        try:
            self.process.stdin.write(data)
            self.process.stdin.flush()
        except OSError:
            self.fail()

    def put(self, name, worker):
        """Pass one encrypted piece on, block by block."""
        self.write(json.dumps({'do': 'put', 'name': name}).encode() + b'\n')
        while True:
            head = worker.exactly(4)
            size = int.from_bytes(head, 'big')
            self.write(head + worker.exactly(size) if size else head)
            self.sent_bytes += size
            if not size:
                break
            # Slow down for this block only. Time that was not used is not saved up.
            self.begin = max(self.begin + size / self.max_speed, time.monotonic() - 1)
            time.sleep(max(0, self.begin - time.monotonic()))
        checksum = worker.exactly(64)
        self.write(checksum)
        self.answer()
        self.known[name] = checksum.decode('ascii')
        self.sent_pieces += 1

    def finish(self, pieces, about):
        data = json.dumps({'pieces': {name: self.known[name] for name in pieces},
                           'about': about}).encode()
        self.write(json.dumps({'do': 'finish', 'size': len(data)}).encode() + b'\n' + data)
        return self.answer()

    def close(self):
        self.process.kill()
        self.process.wait()


class Worker:
    """A small container from the app image that reads the volumes and encrypts."""

    def __init__(self, deployment, alarm, script, volumes, environment=None, network='none',
                 writable=(), memory='256m', private_key=None, arguments=()):
        environment = environment or {}
        mounts = []
        for key, volume in volumes.items():
            mounts += ['--mount', 'type=volume,src=' + volume + ',dst=/volumes/' + key
                       + ('' if key in writable else ',readonly')]
        if private_key:
            # Only in memory: --memory-swap below keeps it from being swapped to disk.
            mounts += ['--tmpfs', '/private:rw,noexec,nosuid,nodev,size=64k,mode=0700']
        self.process = alarm.watch(subprocess.Popen(
            ['docker', 'run', *NO_LOG, '--rm', '-i', '--pull', 'never', '--network', network, '--read-only',
             '--user', '0:0', '--memory', memory, '--memory-swap', memory,
             # At most one core, and less than that when ClickSec needs the processor.
             '--cpus', '1', '--cpu-shares', '256',
             '--security-opt', 'no-new-privileges:true',
             '--label', 'org.clicksec.backup=' + deployment.project,
             '--mount', 'type=bind,src=' + str(HERE) + ',dst=/recovery,readonly', *mounts,
             *[part for name in environment for part in ('-e', name)],
             '--entrypoint', 'node', deployment.helper, '/recovery/' + script, *arguments],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env={**os.environ, **environment}, start_new_session=True))
        if private_key:
            self.ask({'do': 'private key', 'key': private_key})

    def ask(self, request):
        self.write(json.dumps(request).encode() + b'\n')

    def write(self, data):
        try:
            self.process.stdin.write(data)
            self.process.stdin.flush()
        except OSError:
            self.fail()

    def line(self):
        data = self.process.stdout.readline()
        if not data:
            self.fail()
        return json.loads(data)

    def exactly(self, size):
        data = self.process.stdout.read(size)
        if len(data) != size:
            self.fail()
        return data

    def fail(self):
        code = self.process.wait()
        said = self.process.stderr.read().decode(errors='replace').strip()[-200:] + killed(code)
        raise RuntimeError('reading the data failed: ' + (said.strip() or 'the helper stopped'))

    def close(self):
        """End it kindly: closing its input makes it clean up."""
        try:
            self.process.stdin.close()
            self.process.wait(30)
        except (OSError, subprocess.TimeoutExpired):
            self.process.kill()
            self.process.wait()


class Guard:
    """Watches the disk. Its container also cleans up when this program is killed."""

    def __init__(self, deployment, alarm, settings, volume, database=None):
        self.alarm, self.settings = alarm, settings
        self.lowest_free, self.most_extra = None, 0
        self.worker = Worker(deployment, Alarm(), 'recovery_pieces.cjs', {
            'events': volume, **({'database': database} if database else {})},
                             writable=('events',), memory='96m')
        self.worker.ask({'do': 'guard', 'volume': 'events', 'prefix': PREFIX,
                         'minFree': settings.min_free, 'maxHeld': settings.max_extra,
                         'grows': database and 'database/' + recovery_database.HISTORY})
        ready = self.worker.line()
        if ready['cleaned']:
            log('removed what an earlier backup, which was killed, had left in ClickHouse')
        self.lowest_free = ready['freeBytes']
        self.closing = False
        if ready['freeBytes'] < settings.min_free:
            self.close(finished=True)
            raise Stopped('disk nearly full', 'only ' + str(ready['freeBytes'] // 2**20) + ' MB is free on this server, '
                          'less than CLICKSEC_BACKUP_MIN_FREE_GB; no backup was started')
        threading.Thread(target=self.follow, daemon=True).start()

    def follow(self):
        for line in self.worker.process.stdout:
            value = json.loads(line)
            self.lowest_free = min(self.lowest_free, value['freeBytes'])
            self.most_extra = max(self.most_extra, value['heldBytes'])
            if value.get('stopped') == 'free':
                self.alarm.ring('disk nearly full', 'the disk of this server had only ' + str(value['freeBytes'] // 2**20)
                                + ' MB free; the backup stopped itself and cleaned up')
            elif value.get('stopped') == 'held':
                self.alarm.ring('too much extra space', 'the backup held ' + str(value['heldBytes'] // 2**20) + ' MB of extra '
                                'space, more than allowed; it stopped itself and cleaned up')
        if not self.closing:
            self.alarm.ring('disk guard ended', 'the disk guard ended; without it a backup is not safe')

    def close(self, finished=False):
        """After a failure this takes 15 seconds, because ClickHouse may still hold more."""
        if self.closing:
            return
        self.closing = True
        if finished:
            self.worker.ask({'finished': True})
        self.worker.close()


def part_name(salt, part):
    """The name of the piece that holds a part. A finished part never changes."""
    facts = json.dumps(('part', part['uuid'], part['name'], part['hash']), separators=(',', ':'))
    return hmac.new(salt.encode(), facts.encode(), hashlib.sha256).hexdigest()


class Copy:
    """One backup on its way: what it needs, and what is known about it."""

    def __init__(self, deployment, settings, progress):
        self.deployment, self.settings, self.progress = deployment, settings, progress
        self.alarm = Alarm()
        self.pieces, self.workers = [], []
        self.other = self.guard = None
        self.salt = settings.salt()

    def worker(self, *args, **kwargs):
        worker = Worker(self.deployment, self.alarm, *args, **kwargs)
        self.workers.append(worker)
        return worker

    def secrets_for_worker(self):
        return {'do': 'settings', 'salt': self.salt, 'recipients': self.settings.recipients,
                'known': list(self.other.known)}

    def relay(self, worker, until):
        """Pass pieces on until the worker reports a result with this key."""
        while True:
            self.alarm.check()
            value = worker.line()
            if until in value:
                return value
            name = value['piece']
            if not value.get('known'):
                self.other.put(name, worker)
            elif name not in self.other.known:
                raise RuntimeError('a piece was taken for sent and is not there')

    def close(self):
        for worker in self.workers:
            worker.close()
        if self.other:
            self.other.close()
        if self.guard:
            self.guard.close()


def events_volume(deployment):
    """The volume of ClickHouse, also when ClickSec is not running."""
    for container in deployment.containers():
        if container['Config']['Labels'].get('com.docker.compose.service') == recovery_events.SERVICE:
            for mount in container['Mounts']:
                if mount['Destination'] == recovery_events.DATA and mount['Type'] == 'volume':
                    return mount['Name']
    raise ValueError('this ClickSec has no ClickHouse volume')


def sort_volumes(state, refuse=refuse_at_once):
    """Return {(service, place): volume} to copy, and what is left out with the reason."""
    unknown = set(state['services']) - SUPPORTED
    if unknown:
        refuse('a backup without stopping does not know this service yet: '
                         + ', '.join(sorted(unknown)))
    wanted, left_out = {}, {}
    for service, value in state['services'].items():
        for mount in value['mounts']:
            if mount['Type'] != 'volume':
                continue
            place = (service, mount['Destination'])
            if mount['Destination'].startswith(QUEUES):
                left_out[mount['Name']] = 'logs that had not reached ClickHouse yet'
            elif place in LEFT_OUT:
                left_out[mount['Name']] = LEFT_OUT[place]
            else:
                wanted[place] = mount['Name']
    return wanted, left_out


def complete_compose(deployment, state, refuse=refuse_at_once):
    """Compose leaves services of a profile out of its answer, but a restore needs their settings."""
    def missing():
        return set(state['services']) - set(state['compose'].get('services') or {})
    if missing():
        try:
            state['compose'] = deployment.compose_config('--profile', '*')
        except ValueError:
            pass
    if missing():
        refuse('Compose does not name these services, although they have containers: ' + ', '.join(sorted(missing()))
               + '. List all files in CLICKSEC_COMPOSE_FILES, and set COMPOSE_PROFILES if they belong to a profile')


def examine(deployment, refuse=refuse_at_once):
    """Everything that can be seen beforehand. A copy and the check use the same rules.

    Returns the install, {(service, place): volume} to copy, and what is left out.
    """
    state = deployment.describe(refuse)
    if deployment.single_node(state):
        refuse('a backup without stopping does not support the packaged single-node install')
    stopped = {'app', recovery_database.SERVICE, recovery_events.SERVICE} - set(state['running'])
    if stopped:
        refuse('ClickSec is not running, so it cannot be copied this way; not running: ' + ', '.join(sorted(stopped)))
    wanted, left_out = sort_volumes(state, refuse)
    for service, place in ((recovery_events.SERVICE, recovery_events.DATA),
                           (recovery_database.SERVICE, recovery_database.DATA)):
        if service in state['services'] and (service, place) not in wanted:
            refuse('the service ' + service + ' has no volume at ' + place)
    complete_compose(deployment, state, refuse)
    database = (state['compose'].get('services') or {}).get(recovery_database.SERVICE)
    if database:
        try:
            recovery_database.replica_set(database.get('command'))
        except ValueError as error:
            refuse('the service ' + recovery_database.SERVICE + ': ' + str(error))
    folders = folder_sources(state)
    paths = deployment.configuration_files(state) | {
        Path(mount['Source']) for service in state['services'].values() for mount in service['mounts']
        if mount['Type'] == 'bind' and 'sha256' in mount and mount['Source'] not in folders}
    sizes = {str(path): path.stat().st_size for path in paths}
    if sum(sizes.values()) > MOST_SETTINGS:
        largest = max(sizes, key=sizes.get)
        refuse('the settings files are larger than ' + str(MOST_SETTINGS // 2**20) + ' MB together; the largest is '
               + largest)
    try:
        validate_deployment(state)
    except ValueError as error:
        if refuse is refuse_at_once or not str(error).startswith('configuration file bind'):
            refuse('a restore could not read the facts about this install: ' + str(error))
    return state, wanted, left_out


def copy_settings(copy, state, manifest):
    """Settings files are small, so they travel inside the encrypted list."""
    deployment = copy.deployment
    paths = set(deployment.configuration_files(state))
    aliases, hashes, folders = {}, {}, set()
    for name, service in state['services'].items():
        for mount in service['mounts']:
            if mount['Type'] == 'bind' and 'sha256' in mount:
                path = Path(mount['Source']).resolve()
                if str(path) != mount['Source']:
                    aliases[mount['Source']] = str(path)
                paths.add(path)
                hashes.setdefault(path, []).append((name, mount['sha256']))
                if mount.get('folder'):
                    folders.add(path)
    if aliases:
        manifest['configuration_aliases'] = aliases
    for index, path in enumerate(sorted(paths)):
        name = 'configuration-' + str(index)
        data = deployment.settings_bytes(path, path in folders)
        for service, expected in hashes.get(path, ()):
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError('settings of the service ' + service + ' changed while they were copied: ' + str(path))
        manifest['configuration_files'][str(path)] = name
        manifest['configuration_data'][name] = base64.b64encode(data).decode()
        access = path.stat()
        manifest['configuration_access'][str(path)] = [
            stat.S_IMODE(access.st_mode), access.st_uid, access.st_gid]


def place(part):
    return part['database'], part['table'], part['partition']


def in_batches(items, largest, count=50):
    """Take small days together, so that a small install does not take a step for each."""
    batch, size = [], 0
    for key, value in items:
        if batch and (size + value > largest or len(batch) == count):
            yield batch
            batch, size = [], 0
        batch.append(key)
        size += value
    if batch:
        yield batch


def copy_events(copy, reader, manifest):
    """Send finished parts. A table's day is held only while it is being sent."""
    execute = copy.deployment.execute
    sent = {}

    def piece_of(part):
        return part_name(copy.salt, part)

    def record(part, piece):
        sent[part['path']] = {'piece': piece, 'hash': part['hash'], 'rows': part['rows'],
                              'bytes': part['bytes']}

    tables, parts = recovery_events.tables(execute), recovery_events.parts(execute)
    waiting = {}
    for part in parts:
        if part['active']:
            waiting.setdefault(place(part), []).append(part)
    missing = []
    for key, members in sorted(waiting.items()):
        if all(piece_of(part) in copy.other.known for part in members):
            for part in members:
                record(part, piece_of(part))
        else:
            missing.append((key, sum(part['bytes'] for part in members)))
    for number, keys in enumerate(in_batches(missing, copy.settings.max_extra // 8)):
        copy.alarm.check()
        # Merging may have replaced these parts meanwhile, so hold first and then look.
        for attempt in range(3):
            label = PREFIX + manifest['created'] + '_' + str(number) + '_' + str(attempt)
            recovery_events.hold(execute, keys, label)
            reader.ask({'do': 'list', 'volume': 'events', 'below': 'shadow/' + label})
            held = copy.relay(reader, 'list')['list']
            facts = {part['path']: part for part in recovery_events.parts(execute)}
            # Each table and day must be there, unless it expired just now.
            found = {place(facts[path]) for path in held if path in facts}
            active = {place(part) for part in facts.values() if part['active']}
            if set(held) <= set(facts) and set(keys) & active <= found:
                break
            recovery_events.release(execute, label)
        else:
            raise RuntimeError('the parts of a table changed too fast to be read')
        reader.ask({'do': 'parts', 'volume': 'events', 'below': 'shadow/' + label,
                    'parts': [{'path': path, 'piece': piece_of(facts[path])} for path in held]})
        copy.relay(reader, 'parts')
        copy.alarm.check()
        for path in held:
            record(facts[path], piece_of(facts[path]))
        recovery_events.release(execute, label)
    if recovery_events.tables(execute) != tables:
        raise RuntimeError('a table was changed during the backup, for example by an upgrade')
    copy.pieces += [part['piece'] for part in sent.values()]
    manifest['events'] = {'tables': tables, 'parts': sent}


def copy_tree(copy, reader, place, key, volume, manifest):
    reader.ask({'do': 'tree', 'volume': key, 'label': place[0]})
    result = copy.relay(reader, 'tree')
    copy.pieces += result['tree']
    manifest['trees'][volume] = {'pieces': result['tree'], 'files': result['files']}
    manifest['volume_bytes'][volume] = result['bytes']


def backup_running(deployment, settings, progress=None):
    progress = progress or Progress()
    progress.start('checking the install')
    deployment.check_helper()
    state, wanted, left_out = examine(deployment)
    name_skipped(deployment.skipped)
    environment = deployment.service_environment(state, 'app')
    copy = Copy(deployment, settings, progress)
    created = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    manifest = {'version': version_for(VERSION, state), 'not_included': list(deployment.skipped), 'created': created, 'deployment': state,
                'images': deployment.images(state), 'left_out': left_out, 'trees': {},
                'volume_bytes': dict.fromkeys(left_out, 0), 'configuration_files': {},
                'configuration_access': {}, 'configuration_data': {}}
    places = {place: 'v' + str(index) for index, place in enumerate(sorted(wanted))}
    events = wanted.pop((recovery_events.SERVICE, recovery_events.DATA))
    database = wanted.pop((recovery_database.SERVICE, recovery_database.DATA))
    try:
        progress.start('connecting to the other machine')
        copy.other = OtherMachine(settings, copy.alarm)
        copy.guard = Guard(deployment, copy.alarm, settings, events, database)
        reader = copy.worker('recovery_pieces.cjs', {
            'events': events, **{places[place]: volume for place, volume in wanted.items()}})
        reader.ask(copy.secrets_for_worker())
        progress.start('copying the settings')
        copy_settings(copy, state, manifest)
        # The promise of this copy: every log accepted before this moment is in it.
        progress.start('waiting for logs that are still on their way')
        manifest['logs'] = recovery_queue.wait(deployment, state, settings.queue_wait)
        # Events go first. The database then never names an event that the copy lacks.
        progress.start('copying the events')
        reader.ask({'do': 'definitions', 'volume': 'events', 'stamp': created})
        value = copy_definitions(copy, reader)
        copy_events(copy, reader, manifest)
        manifest['events']['definitions'] = value['piece']
        manifest['volume_bytes'][events] = value['bytes'] + sum(
            part['bytes'] for part in manifest['events']['parts'].values())
        manifest['events']['volume'] = events
        progress.start('copying the database')
        dump = copy.worker('recovery_dump.cjs', {}, recovery_database.dump_request(environment),
                           network='container:' + deployment.ids[recovery_database.SERVICE])
        dump.ask(copy.secrets_for_worker())
        manifest['database'] = copy.relay(dump, 'database')['database']
        manifest['database']['volume'] = database
        manifest['volume_bytes'][database] = manifest['database']['bytes'] * 2 + 512 * 2**20
        copy.pieces += [piece for _name, piece in manifest['database']['pieces']]
        # Keys, objects and identities go after the database that names them.
        progress.start('copying keys, objects and identities')
        for place, volume in sorted(wanted.items(), key=lambda item: item[0][1] != KEYSTORE):
            copy_tree(copy, reader, place, places[place], volume, manifest)
        if ('app', KEYSTORE) in places:
            reader.ask({'do': 'keys', 'volume': places['app', KEYSTORE]})
            usable = {key['id'] for key in copy.relay(reader, 'keys')['keys'] if key['usable']}
            if not set(manifest['database']['secretKeyIds']) <= usable:
                raise ValueError('a stored secret needs an encryption key that is not in the key store')
        progress.start('finishing the copy')
        copy.guard.close(finished=True)
        copy.alarm.check()
        progress.stop()
        manifest['seconds'] = dict(progress.seconds)
        manifest['extra_space'] = {'most_bytes': copy.guard.most_extra,
                                   'lowest_free_bytes': copy.guard.lowest_free}
        reader.ask({'do': 'seal', 'text': json.dumps(manifest)})
        about = copy.relay(reader, 'sealed')['sealed']
        answer = copy.other.finish(sorted(set(copy.pieces)), about)
    except (RuntimeError, OSError, ValueError):
        # When the guard stops everything, other errors only follow from that.
        copy.alarm.check()
        raise
    finally:
        copy.close()
    name, damaged = answer['copy'], answer['damagedCopies']
    facts = {'copy': name, 'damagedCopies': damaged, 'sizeBytes': copy.other.sent_bytes, 'pieces': len(set(copy.pieces)),
             'sentPieces': copy.other.sent_pieces, 'logsCompleteUpTo': manifest['logs']['complete_up_to'],
             'behind': sorted(manifest['logs']['behind']),
             'notIncluded': [item['name'] for item in deployment.skipped],
             'mostExtraBytes': copy.guard.most_extra, 'seconds': manifest['seconds']}
    log('copy ' + name + ' is complete on the other machine; sent '
        + str(copy.other.sent_bytes // 2**20) + ' MB')
    if manifest['logs']['complete_up_to'] is None:
        log('NOTE: some logs had not reached ClickHouse in time, so the newest logs may be missing')
    if damaged:
        log('WARNING: the other machine found damage in these older copies: ' + ', '.join(damaged))
    return facts


def disk_facts(deployment, volumes):
    """Return {volume: (bytes used, bytes free where it lies)}. Files may come and go meanwhile."""
    names = {'v' + str(index): volume for index, volume in enumerate(sorted(volumes))}
    output = deployment.docker([
        'run', '--rm', '--network', 'none', '--read-only', '--memory', '128m', '--user', '0:0', '--entrypoint', 'sh',
        *[part for key, volume in names.items()
          for part in ('--mount', 'type=volume,src=' + volume + ',dst=/volumes/' + key + ',readonly')],
        deployment.helper, '-c', 'cd /volumes; for v in *; do echo "$v $(du -sk $v 2>/dev/null | tail -n 1 | cut -f 1) '
        '$(df -Pk $v | tail -n 1 | tr -s " " | cut -d " " -f 4)"; done']).decode()
    return {names[key]: (int(used) * 1024, int(free) * 1024)
            for key, used, free in (line.split() for line in output.splitlines())}


def check_running(deployment, settings, problems):
    """Would a copy start, and could it get to its end? Changes nothing, here or there.

    Goes on after a problem, so that one run names them all: `problems` gets them, and may
    hold some already. Without a deployment it looks only at the rest. Returns what it found.
    """
    facts = {}
    wrong_key = any('PUBLIC_KEY' in problem for problem in problems)
    wrong_address = any('CLICKSEC_BACKUP_TO' in problem for problem in problems)

    def refuse(problem):
        if problem not in problems:
            problems.append(problem)

    def attempt(step, action):
        log('checking ' + step)
        try:
            return action()
        except (RuntimeError, OSError, ValueError, KeyError) as error:
            said = str(error)
            refuse(said if said.startswith(step + ': ') else step + ': ' + said)

    def megabytes(size):
        return str(size // 2**20) + ' MB'

    def folder():
        nearest = next(path for path in (settings.state, *settings.state.resolve().parents) if path.exists())
        if not nearest.is_dir() or not os.access(nearest, os.W_OK | os.X_OK):
            raise ValueError('no files can be written in ' + str(nearest))
        return settings.salt(only_look=True)

    alarm, workers = Alarm(), []

    def worker(*args, **kwargs):
        workers.append(Worker(deployment, alarm, *args, **kwargs))
        return workers[-1]

    def encryption():
        helper = worker('recovery_pieces.cjs', {}, memory='96m')
        helper.ask({'do': 'settings', 'salt': '', 'recipients': settings.recipients, 'known': []})
        helper.ask({'do': 'seal', 'text': 'nothing'})
        helper.line()

    def database():
        environment = deployment.service_environment(state, 'app')
        return set(worker('recovery_dump.cjs', {}, recovery_database.check_request(environment),
                          network='container:' + deployment.ids[recovery_database.SERVICE]).line()['secretKeyIds'])

    def keys():
        helper = worker('recovery_pieces.cjs', {'keys': wanted['app', KEYSTORE]}, memory='96m')
        helper.ask({'do': 'keys', 'volume': 'keys'})
        if not needed <= {key['id'] for key in helper.line()['keys'] if key['usable']}:
            raise ValueError('a stored secret needs an encryption key that is not in the key store')

    def events():
        tables = recovery_events.tables(deployment.execute)
        if recovery_events.query(deployment.execute, recovery_events.MAY_HOLD).strip() != '1':
            raise ValueError('the user of ClickHouse may not hold parts (ALTER FREEZE PARTITION)')
        return tables and [part for part in recovery_events.parts(deployment.execute) if part['active']]

    def queues():
        behind = [name for name in recovery_queue.SERVICES if not recovery_queue.can_be_asked(deployment, state, name)]
        if behind:
            log('NOTE: it cannot be seen whether logs wait in ' + ', '.join(behind)
                + '. A copy is made all the same, but cannot say up to when it holds all logs')

    def here():
        sizes = disk_facts(deployment, set(wanted.values()))
        free = min(sizes[wanted[place]][1] for place in (
            (recovery_events.SERVICE, recovery_events.DATA), (recovery_database.SERVICE, recovery_database.DATA)))
        facts['freeBytes'] = free
        log('free on this server: ' + megabytes(free))
        if free < settings.min_free:
            refuse('only ' + megabytes(free) + ' is free on this server, less than CLICKSEC_BACKUP_MIN_FREE_GB')
        return {volume: used for volume, (used, _free) in sizes.items()}

    def there():
        other = OtherMachine(settings, alarm)
        other.close()
        return other

    try:
        salt = attempt('the folder of the backup', folder)
        if deployment and attempt('the helper', lambda: deployment.check_helper() or True):
            if not wrong_key:
                attempt('the encryption', encryption)
            state, wanted, _left_out = attempt('the install', lambda: examine(deployment, refuse)) or (None, {}, {})
            name_skipped(deployment.skipped)
        else:
            state, wanted = None, {}
        sizes = parts = None
        if state:
            attempt('the images', lambda: deployment.images(state))
            running = set(state['running'])
            if {'app', recovery_database.SERVICE} <= running:
                needed = attempt('the database', database)
                if needed and ('app', KEYSTORE) in wanted:
                    attempt('the encryption keys', keys)
                elif needed:
                    refuse('the app has no volume with its encryption keys, but stored secrets need them')
            if recovery_events.SERVICE in running:
                parts = attempt('ClickHouse', events)
            attempt('the collectors', queues)
            if {(recovery_events.SERVICE, recovery_events.DATA),
                    (recovery_database.SERVICE, recovery_database.DATA)} <= set(wanted):
                sizes = attempt('the free space here', here)
        other = None if wrong_address else attempt('the other machine', there)
        if other:
            facts['otherFreeBytes'] = other.greeting['freeBytes']
            log('free on the other machine: ' + megabytes(other.greeting['freeBytes']) + '; it takes '
                + megabytes(other.greeting['mayAddBytes']) + ' more today and has ' + str(len(other.known)) + ' pieces')
        if other and salt and sizes is not None and parts is not None:
            # Too high rather than too low: the database counts in full, and nothing as compressed.
            events_place = wanted[recovery_events.SERVICE, recovery_events.DATA]
            size = sum(used for volume, used in sizes.items() if volume != events_place) + sum(
                part['bytes'] for part in parts if part_name(salt, part) not in other.known)
            facts['mostToSendBytes'] = size
            log('a copy now would send at most about ' + megabytes(size))
            for left, what in ((other.greeting['freeBytes'] - SPARE, 'can use only %s of its disk'),
                               (other.greeting['mayAddBytes'], 'takes only %s more today')):
                if left < size:
                    refuse('the other machine ' + what % megabytes(max(0, left)) + ', and a copy may need '
                           + megabytes(size))
    finally:
        for helper in workers:
            helper.close()
    return {'wouldStart': not problems, 'problems': problems,
            'notIncluded': [item['name'] for item in deployment.skipped] if deployment else [], **facts}


def copy_definitions(copy, reader):
    piece = None
    while True:
        value = reader.line()
        if 'definitions' in value:
            copy.pieces.append(piece)
            return {**value, 'piece': piece}
        piece = value['piece']
        copy.other.put(piece, reader)
