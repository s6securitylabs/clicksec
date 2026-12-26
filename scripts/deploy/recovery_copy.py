"""Open a copy that is kept in encrypted pieces, and fill a new install from it."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tempfile
import threading

import recovery_database
import recovery_events
from recovery import log
from recovery_manifest import KEYSTORE, validate_running
from recovery_running import HERE, SSH_OPTIONS, Alarm, Worker

MB = 2**20
SETTINGS = 'clicksec-restore-'


def first_key(source):
    """Read up to the first key. Whoever sends it may keep the other end open for ever."""
    waiting = threading.Timer(5, log, ['still waiting for the private key, a whole line on the input'])
    waiting.daemon = True
    waiting.start()
    try:
        data = b''
        while len(data) < 65536:
            line = source.readline(65536)
            data += line
            if not line or line.startswith(b'AGE-SECRET-KEY-1'):
                break
        return data
    finally:
        waiting.cancel()


def read_key(given):
    """Take the private key from a private file, a file descriptor, or - for standard input."""
    given = str(given)
    if 'AGE-SECRET-KEY' in given.upper():
        raise ValueError('that is the private key itself, and others may have seen it now: it is in the '
                         'list of processes and perhaps in the history of your shell. Make a new key, '
                         'and give a file or - for standard input')
    number = '0' if given == '-' else (re.fullmatch(r'/(?:dev|proc/self)/fd/(\d+)', given) or [None, None])[1]
    try:
        with os.fdopen(os.dup(int(number)) if number else os.open(given, os.O_RDONLY), 'rb') as source:
            about = os.fstat(source.fileno())
            # A sealed file in memory, as a secret store may give it, has no name that others
            # could open, so its mode says nothing.
            if stat.S_ISREG(about.st_mode) and about.st_nlink and about.st_mode & 0o077:
                raise ValueError('others can read the file with the private key; run chmod 600 on it')
            if source.isatty():
                raise ValueError('send the private key through a pipe; typed here it would be shown')
            if stat.S_ISREG(about.st_mode):
                source.seek(0)  # Whoever wrote it may have left the position at the end.
                data = source.read(65536)
            else:
                data = first_key(source)
    except OSError as error:
        raise ValueError('the private key could not be read: ' + (error.strerror or 'unknown')) from None
    lines = [line.strip() for line in data.decode('ascii', 'replace').splitlines()]
    keys = [line for line in lines if line and not line.startswith('#')]
    if not keys or not all(re.fullmatch(r'AGE-SECRET-KEY-1[0-9A-Z]{58}', key) for key in keys):
        raise ValueError('what was given is not a private key made by age-keygen')
    return '\n'.join(keys) + '\n'


class Giver:
    """Hands out copies and pieces: a folder here, or the other machine over SSH."""

    def __init__(self, source, ssh='ssh'):
        if Path(source).is_dir():
            command = [sys.executable, '-B', str(HERE / 'clicksec-backup-receiver.py'), 'give', str(source)]
        elif re.fullmatch(r'[A-Za-z0-9][\w.-]*@[\w.-]+', source, re.ASCII):
            command = [*shlex.split(ssh), *SSH_OPTIONS, source, 'give']
        else:
            raise ValueError('give a folder with copies, or an address like restore@backups.example.com')
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.PIPE)

    def ask(self, name):
        """Return the file name, size and checksum. The data follows, for blocks()."""
        try:
            self.process.stdin.write(name.encode() + b'\n')
            self.process.stdin.flush()
        except OSError:
            pass
        line = self.process.stdout.readline()
        try:
            answer = json.loads(line)
        except ValueError:
            self.close()
            raise RuntimeError('the machine with the copies: ' + (
                self.process.stderr.read().decode(errors='replace').strip()[-300:]
                or 'the connection was lost')) from None
        if not answer.get('ok'):
            raise RuntimeError('the machine with the copies: ' + str(answer.get('why')))
        return answer['file'], answer['size'], answer.get('sha256')

    def blocks(self, size):
        while size:
            data = self.process.stdout.read(min(size, MB))
            if not data:
                raise RuntimeError('the connection to the machine with the copies was lost')
            size -= len(data)
            yield data

    def close(self):
        self.process.kill()
        self.process.wait()


def find_opener(host):
    """Any ClickSec app image here can open the list, which then names the right images."""
    given = os.environ.get('CLICKSEC_BACKUP_HELPER_IMAGE')
    names = [given] if given else ['clicksec-reference/app:local', *host.docker(
        ['image', 'ls', '-q', '--filter', 'label=org.opencontainers.image.revision']).decode().split()]
    for name in dict.fromkeys(names):
        try:
            host.docker(['run', '--rm', '--pull', 'never', '--network', 'none', '--memory', '64m',
                         '--entrypoint', '/opt/clicksec/bin/age', name, '--version'])
            return json.loads(host.docker(['image', 'inspect', name]))[0]['Id']
        except RuntimeError:
            continue
    raise ValueError('no ClickSec app image was found here. Load the images of the release first')


class EncryptedCopy:
    """The newest copy, or a named one."""

    def __init__(self, host, source, key, name='last'):
        self.key = key  # The key itself, from read_key().
        self.host = host
        self.alarm = Alarm()
        self.giver = Giver(source, os.environ.get('CLICKSEC_BACKUP_SSH') or 'ssh')
        self.workers = []
        try:
            host.helper = find_opener(host)
            found, size, _ = self.giver.ask(name)
            self.name = found.removesuffix('.json')
            listed = json.loads(b''.join(self.giver.blocks(size)))
            opener = self.worker([])
            opener.ask({'do': 'unseal', 'text': listed['about']})
            self.manifest = json.loads(opener.line()['opened'])
            validate_running(self.manifest, set(listed['pieces']))
        except BaseException:
            self.close()
            raise

    def worker(self, arguments, volumes=None, script='recovery_pieces.cjs', opens=True, **options):
        worker = Worker(self.host, self.alarm, script, volumes or {}, writable=volumes or (),
                        private_key=self.key if opens else None, arguments=arguments, **options)
        self.workers.append(worker)
        return worker

    def save_settings(self, folder):
        for name, data in self.manifest['configuration_data'].items():
            (folder / name).write_bytes(base64.b64decode(data, validate=True))

    def send(self, name, worker, request):
        """Bring one piece here and pass it on. It is never written to disk as it is."""
        _file, size, checksum = self.giver.ask(name)
        digest, problem = hashlib.sha256(), None
        try:
            worker.ask({**request, 'size': size})
        except RuntimeError as error:
            problem = error
        for data in self.giver.blocks(size):
            digest.update(data)
            try:
                if not problem:
                    worker.write(data)
            except RuntimeError as error:
                problem = error  # Read on: a damaged piece explains it better.
        if digest.hexdigest() != checksum:
            raise RuntimeError('a piece of this copy is damaged; use another copy')
        try:
            if not problem:
                worker.line()
        except RuntimeError as error:
            problem = error
        if problem:
            raise RuntimeError('a piece of this copy could not be unpacked: ' + str(problem))

    def fill(self, volumes, progress):
        """Unpack everything except the database, which needs a running server."""
        saved = self.manifest
        keys = {original: 'v' + str(index) for index, original in enumerate(sorted(volumes))}
        worker = self.worker(['unpack'], {keys[name]: value['name'] for name, value in volumes.items()})
        progress.start('copying the events')
        events = keys[saved['events']['volume']]
        self.send(saved['events']['definitions'], worker, {'volume': events, 'gzip': True})
        for part in saved['events']['parts'].values():
            self.send(part['piece'], worker, {'volume': events, 'gzip': False})
        progress.start('copying keys, objects and identities')
        for original, tree in saved['trees'].items():
            for piece in tree['pieces']:
                self.send(piece, worker, {'volume': keys[original], 'gzip': True})
        keystore = next((mount['Name'] for mount in saved['deployment']['services']['app']['mounts']
                         if mount['Destination'] == KEYSTORE and mount['Type'] == 'volume'), None)
        check_keys(worker, keystore and keys[keystore], saved['database']['secretKeyIds'])
        worker.close()

    def load_database(self, environment, command):
        saved = self.manifest['database']
        worker = self.worker([], script='recovery_dump.cjs',
                             environment=recovery_database.load_request(environment, saved, command),
                             network='container:' + self.host.ids[recovery_database.SERVICE])
        for collection, piece in saved['pieces']:
            self.send(piece, worker, {'name': collection})
        worker.ask({'end': True})
        worker.line()
        worker.close()

    def differences(self, environment, compare):
        """Compare the new databases with what was noted while the copy was made."""
        worker = self.worker([], script='recovery_dump.cjs', opens=False,
                             environment=recovery_database.contents_request(environment),
                             network='container:' + self.host.ids[recovery_database.SERVICE])
        database = worker.line()['contents']
        worker.close()
        found = {part['path']: {'rows': part['rows'], 'hash': part['hash']}
                 for part in recovery_events.parts(self.host.execute) if part['active']}
        recorded = {path: {'rows': part['rows'], 'hash': part['hash']}
                    for path, part in self.manifest['events']['parts'].items()}
        tables = recovery_events.tables(self.host.execute)
        return {'database': compare(self.manifest['database']['contents'], database),
                'events': compare(recorded, found) + compare(
                    {name: {'hash': value} for name, value in self.manifest['events']['tables'].items()},
                    {name: {'hash': value} for name, value in tables.items()})}

    def close(self):
        for worker in self.workers:
            worker.close()
        self.giver.close()


def check_keys(worker, volume, needed):
    """Refuse a copy whose stored secrets could never be read again."""
    if volume is None:
        records = []
    else:
        worker.ask({'do': 'keys', 'volume': volume})
        records = worker.line()['keys']
    usable = {key['id'] for key in records if key['usable']}
    if not {key['id'] for key in records if key['needed']} | set(needed) <= usable:
        raise ValueError('an encryption key that is still needed is missing from the backup')


def temporary_settings():
    return tempfile.TemporaryDirectory(prefix=SETTINGS)
