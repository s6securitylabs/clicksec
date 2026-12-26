"""Docker adapter. Never print resolved environment, credentials or command output."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import shlex
import shutil
import time

from recovery_manifest import folder_entries, sha256
from single_node_install import SERVICES, VOLUME_OWNERS, VOLUME_TARGETS

CHUNK = 4 * 1024 * 1024
HELPER_MEMORY = ['--memory', '128m']
# Docker otherwise also writes all output of a container to a log file on this server:
# a second copy of the data, unencrypted, and up to four times as large.
NO_LOG = ['--log-driver', 'none']
REQUIRED = {'app', 'db', 'ch-server', 'rustfs', 'otel-collector', 'otel-collector-edge'}
LABEL = 'com.docker.compose.'
# A folder with settings is copied into the list of a copy, so it has to stay small.
FOLDER_ENTRIES = 1000
FOLDER_MB = 5

# Runs as root in the helper, so it can read files of any user. It never prints a value of
# its own accord: the files go to its output, which only this program reads.
READ_FOLDER = '''
const fs = require('fs'), path = require('path');
const [most, mostBytes] = process.argv.slice(1).map(Number);
const entries = []; let bytes = 0;
const stop = why => { fs.writeSync(1, JSON.stringify({ refused: why })); process.exit(0); };
const visit = name => {
  const full = path.join('/source', name), state = fs.lstatSync(full);
  if (state.isSymbolicLink()) stop('it holds a symbolic link: ' + name);
  if (!state.isFile() && !state.isDirectory()) stop('it holds a special file: ' + name);
  if (name.includes('\\ufffd')) stop('it holds a name that is not readable text');
  if (entries.length === most) stop('it holds more than ' + most + ' files and folders');
  const entry = { path: name, mode: state.mode & 0o7777, uid: state.uid, gid: state.gid };
  entries.push(entry);
  if (state.isDirectory()) {
    for (const child of fs.readdirSync(full).sort()) visit(name === '.' ? child : name + '/' + child);
    return;
  }
  bytes += state.size;
  if (bytes > mostBytes) stop('it holds more than ' + mostBytes / 2 ** 20 + ' MB');
  const file = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const data = fs.readFileSync(file); fs.closeSync(file);
  if (data.length !== state.size) stop('it changed while it was read: ' + name);
  entry.data = data.toString('base64');
};
try { visit('.'); } catch (error) { stop('it changed or could not be read: ' + error.code); }
fs.writeFileSync(1, JSON.stringify({ entries }));
'''


def made_by_compose(container, image_labels):
    """Did Compose make this container, or somebody by hand from an image with Compose labels?

    Images carry such labels too: Compose adds some when it builds one, and `docker commit`
    keeps all labels of the container. What only the image says, Compose did not say.
    """
    labels = container['Config'].get('Labels') or {}
    if not labels.get(LABEL + 'config-hash') or not labels.get(LABEL + 'container-number'):
        return False
    if labels[LABEL + 'config-hash'] != image_labels.get(LABEL + 'config-hash'):
        return True
    # A service can also run from an image that was committed from itself. Its settings are the
    # same then, but Compose notes which image it really started.
    return bool(container.get('Image')) and labels.get(LABEL + 'image') == container['Image']


def refuse_at_once(problem):
    raise ValueError(problem)


def killed(code):
    """Docker passes on 137 when something was killed. Without a word it looks like a riddle."""
    return ' (killed with exit code 137, most likely for lack of memory)' if code in (137, -9) else ''


class Deployment:
    def __init__(self):
        self.project = os.environ.get('CLICKSEC_PROJECT', 'clicksec')
        self.files = [Path(p).resolve() for p in os.environ.get(
            'CLICKSEC_COMPOSE_FILES', 'docker-compose.yml:docker-compose.reference.yml').split(':')]
        self.compose = ['compose', '-p', self.project]
        missing = [str(path) for path in self.files if not path.is_file()]
        if missing:
            raise ValueError('missing file in CLICKSEC_COMPOSE_FILES: ' + ', '.join(missing))
        for path in self.files:
            self.compose += ['-f', str(path)]
        self.helper = None
        self.ids = {}

    stopped = frozenset()  # Services that recovery stopped itself.
    skipped = ()  # Containers with our labels that Compose did not make. describe() fills it.

    def docker(self, args, **kwargs):
        if args[0] == 'run':
            args = ['run', *NO_LOG, *args[1:]]
        result = subprocess.run(['docker', *args], stderr=subprocess.PIPE,
                                stdout=kwargs.pop('stdout', subprocess.PIPE), **kwargs)
        if result.returncode:
            # Docker's errors can embed resolved secrets; report the operation only.
            raise RuntimeError('docker operation failed: ' + args[0] + killed(result.returncode))
        return result.stdout

    def check_helper(self):
        # Use an already installed image, then its immutable ID for every copy.
        # The app's own image comes first: the install cannot exist without it.
        image = os.environ.get('CLICKSEC_BACKUP_HELPER_IMAGE') or self.app_image()
        self.helper = json.loads(self.docker(['image', 'inspect', image]))[0]['Id']

    def app_image(self):
        for container in self.containers():
            if container['Config']['Labels'].get(LABEL + 'service') == 'app':
                return container['Image']
        return 'clicksec-reference/app:local'

    def helper_file_command(self, source, destination_root, command):
        return self.helper_command(source, destination_root, ['sh', '-c', command])

    def helper_command(self, source, destination_root, command):
        if self.helper is None:
            raise RuntimeError('backup helper must be checked before protected file access')
        source = Path(source).resolve()
        if ',' in str(source) or (destination_root is not None and ',' in str(destination_root)):
            raise ValueError('configuration paths containing commas are unsupported')
        args = [
            'run', '--rm', '--network', 'none', '--read-only', *HELPER_MEMORY,
            '--user', '0:0', '--entrypoint', command[0],
            '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'CHOWN',
            '--cap-add', 'FOWNER',
            '--security-opt', 'no-new-privileges:true',
            '--mount', 'type=bind,src=' + str(source) + ',dst=/source,readonly',
        ]
        if destination_root is not None:
            args += ['--mount', 'type=bind,src=' + str(destination_root) + ',dst=/backup']
        return self.docker([*args, self.helper, *command[1:]])

    def read_folder(self, source):
        """A folder with settings as one text: every file, with owner, group and mode."""
        answer = json.loads(self.helper_command(source, None, [
            'node', '-e', READ_FOLDER, str(FOLDER_ENTRIES), str(FOLDER_MB * 2**20)]))
        if 'refused' in answer:
            raise ValueError(answer['refused'])
        entries = sorted(answer['entries'], key=lambda entry: (entry['path'] != '.', entry['path']))
        data = json.dumps({'folder': entries}, sort_keys=True).encode()
        folder_entries(data)
        return data

    def settings_bytes(self, source, folder=False):
        """What a settings file or folder holds, also when only root may read it."""
        if folder:
            return self.read_folder(source)
        try:
            return Path(source).read_bytes()
        except PermissionError:
            return self.helper_file_command(source, None, 'cat /source')

    def configuration_sha256(self, source):
        try:
            return sha256(source)
        except PermissionError:
            output = self.helper_file_command(
                source, None, 'sha256sum /source',
            ).decode().split()
            if not output or not re.fullmatch(r'[0-9a-f]{64}', output[0]):
                raise RuntimeError('backup helper returned an invalid configuration hash')
            return output[0]

    def copy_configuration(self, source, destination):
        try:
            shutil.copyfile(source, destination)
            return
        except PermissionError:
            pass
        uid = os.getuid()
        gid = os.getgid()
        name = destination.name
        if not re.fullmatch(r'configuration-[0-9]+', name):
            raise ValueError('invalid configuration backup filename')
        command = (
            'umask 077; cat /source > /backup/' + name +
            '; chown ' + str(uid) + ':' + str(gid) + ' /backup/' + name +
            '; chmod 600 /backup/' + name
        )
        self.helper_file_command(source, destination.parent.resolve(), command)

    def containers(self):
        """The containers of this install that Compose made. Everything in recovery asks here."""
        return self.sorted_containers()[0]

    def sorted_containers(self):
        """Return (made by Compose, made by hand from an image that carries our labels)."""
        ids = self.docker(['ps', '-aq', '--filter',
                           'label=' + LABEL + 'project=' + self.project]).decode().split()
        found = json.loads(self.docker(['inspect', *ids])) if ids else []
        images = {}
        for container in found:
            image = container.get('Image')
            if image and image not in images:
                try:
                    images[image] = json.loads(self.docker(['image', 'inspect', image]))[0]['Config'].get('Labels') or {}
                except RuntimeError:
                    images[image] = {}  # Somebody removed the image. Then only the container counts.
        made, by_hand = [], []
        for container in found:
            if made_by_compose(container, images.get(container.get('Image'), {})):
                made.append(container)
            elif 'org.clicksec.backup' not in container['Config']['Labels']:  # Our own helpers.
                by_hand.append(container)
        return made, by_hand

    def compose_config(self, *options):
        try:
            return json.loads(self.docker([*self.compose, *options, 'config', '--format', 'json']))
        except RuntimeError:
            raise ValueError('docker compose cannot read the files in CLICKSEC_COMPOSE_FILES; to see why, '
                             'run "docker compose config --quiet" with them') from None

    def describe(self, refuse=refuse_at_once):
        """Look at the whole install. refuse() gets each problem; without it the first one ends this."""
        try:
            config = self.compose_config()
        except ValueError as error:
            refuse(str(error))
            config = {}
        result = {'project': self.project, 'compose': config, 'services': {}, 'running': []}
        made, by_hand = self.sorted_containers()
        names = {}
        for container in made:
            service = container['Config']['Labels'][LABEL + 'service']
            names.setdefault(service, []).append(container.get('Name', '').lstrip('/'))
            if len(names[service]) > 1:
                continue
            self.ids[service] = container['Id']
            mounts = []
            for mount in container['Mounts']:
                item = {key: mount[key] for key in ('Type', 'Destination', 'RW')}
                if mount['Type'] == 'volume':
                    item['Name'] = mount['Name']
                elif mount['Type'] == 'bind':
                    item['Source'] = mount['Source']
                    try:
                        item.update(self.look_at_bind(mount))
                    except (ValueError, RuntimeError, OSError) as error:
                        refuse('the service ' + service + ' uses ' + mount['Source'] + ', and '
                               + (error.strerror if isinstance(error, OSError) and error.strerror else str(error)))
                elif mount['Type'] != 'tmpfs':
                    refuse('the service ' + service + ' has a mount of the kind ' + mount['Type'] + ' at '
                           + mount['Destination'] + ', which recovery does not know')
                mounts.append(item)
            result['services'][service] = {
                'image': container['Image'], 'environment': sorted(container['Config']['Env'] or []),
                'entrypoint': container['Config']['Entrypoint'], 'command': container['Config']['Cmd'],
                'mounts': sorted(mounts, key=lambda mount: mount['Destination']),
            }
            if container['State']['Running']:
                result['running'].append(service)
        for service, found in sorted(names.items()):
            if len(found) > 1:
                refuse('the service ' + service + ' has ' + str(len(found)) + ' containers ('
                       + ', '.join(sorted(found)) + '); recovery does not support a scaled or duplicate service')
        self.look_at_skipped(by_hand, result, refuse)
        if self.single_node(result):
            if set(result['services']) != SERVICES:
                raise ValueError('complete supported deployment containers required')
            expected = {(VOLUME_OWNERS[name], VOLUME_TARGETS[name]):
                        config['volumes'][name]['name'] for name in VOLUME_TARGETS}
            actual = {}
            for service, value in result['services'].items():
                for mount in value['mounts']:
                    if mount['Type'] != 'volume':
                        continue
                    key = (service, mount['Destination'])
                    if key in actual or not mount['RW']:
                        raise ValueError('duplicate or unwritable supported state')
                    actual[key] = mount['Name']
            if actual != expected or len(set(actual.values())) != len(expected):
                raise ValueError('supported state is missing, shared or anonymous')
            state = self.installation_state()
            result['installationSha256'] = self.configuration_sha256(state)
        elif not REQUIRED <= result['services'].keys():
            refuse('these services of the reference deployment have no container made by Compose: '
                   + ', '.join(sorted(REQUIRED - result['services'].keys())))
        result['running'].sort()
        return result

    def look_at_bind(self, mount):
        """Facts about a file or folder of the host that a service uses. Never what is in it."""
        source = Path(mount['Source'])
        if source.is_file():
            return {'sha256': self.configuration_sha256(source)}
        if source.is_dir():
            if mount['RW']:
                raise ValueError('may write into this folder; only a read-only folder can be copied')
            try:
                data = self.read_folder(source)
            except ValueError as error:
                raise ValueError('this folder cannot be copied: ' + str(error)) from None
            return {'folder': True, 'sha256': hashlib.sha256(data).hexdigest()}
        if str(source) != '/dev/null':
            raise ValueError('that is a device, a socket or gone, so it cannot be copied')
        return {}

    def look_at_skipped(self, by_hand, state, refuse):
        ours = {mount['Name'] for service in state['services'].values()
                for mount in service['mounts'] if mount['Type'] == 'volume'}
        self.skipped = []
        for container in by_hand:
            name, running = container.get('Name', '').lstrip('/'), container['State']['Running']
            self.skipped.append({'name': name, 'running': running, 'image': container['Config'].get('Image') or '',
                                 'service': container['Config']['Labels'].get(LABEL + 'service') or ''})
            for volume in sorted({mount.get('Name') for mount in container['Mounts']} & ours) if running else ():
                refuse('the container ' + name + ', which Compose did not make, runs and uses the volume '
                       + volume + ' of this install')
        self.skipped.sort(key=lambda item: item['name'])

    @staticmethod
    def single_node(state):
        return state['compose'].get('services', {}).get('app', {}).get(
            'environment', {}).get('CLICKSEC_SUPPORTED_PROFILE') == 'single-node'

    def installation_state(self):
        if len(self.files) != 1 or self.files[0].name != 'deployment.compose.json':
            raise ValueError('supported recovery requires original installed configuration')
        path = self.files[0].parent / 'installation.json'
        if path.is_symlink() or not path.is_file():
            raise ValueError('original installation identity required')
        return path

    def configuration_files(self, state):
        paths = set(self.files)
        if self.single_node(state):
            paths.add(self.installation_state())
        elif self.files:
            # Compose reads .env from the project directory, the directory of
            # the first Compose file, not from the caller's working directory.
            # Protect that file wherever recovery is run from.
            environment = self.files[0].parent / '.env'
            if environment.is_file():
                paths.add(environment.resolve())
        return paths

    def images(self, state):
        """Record what each image is, in terms that survive a move to another host.

        An image ID depends on how Docker stores images. The layers do not.
        """
        references = {item['Config']['Labels'][LABEL + 'service']: item['Config']['Image']
                      for item in self.containers()}
        result = {}
        for service, value in state['services'].items():
            image = json.loads(self.docker(['image', 'inspect', value['image']]))[0]
            result[service] = {'reference': references[service], **image_identity(image)}
        return result

    def execute(self, service, command, environment=None, stdin=None):
        """Run a command in a service. Values go through the environment, not the arguments."""
        environment = environment or {}
        names = [part for name in environment for part in ('-e', name)]
        return self.docker(['exec', '-i', *names, self.ids[service], *command],
                           env={**os.environ, **environment}, input=stdin or b'')

    def execute_beside(self, service, command, environment=None):
        """Run a command from a service's image in its own small container.

        It shares only the network of the service, and cannot use up its memory.
        """
        environment = environment or {}
        names = [part for name in environment for part in ('-e', name)]
        container = self.ids[service]
        image = self.docker(['inspect', '--format', '{{.Image}}', container]).decode().strip()
        return self.docker(['run', '--rm', '--pull', 'never', '--network', 'container:' + container,
                            '--memory', '256m', *names, '--entrypoint', command[0], image,
                            *command[1:]], env={**os.environ, **environment})

    def service_environment(self, state, service):
        return dict(item.split('=', 1) for item in state['services'][service]['environment']
                    if '=' in item)

    def volume_bytes(self, volume):
        output = self.docker(['run', '--rm', '--network', 'none', '--read-only', *HELPER_MEMORY,
                              '--user', '0:0', '--entrypoint', 'du',
                              '--mount', 'type=volume,src=' + volume + ',dst=/data,readonly',
                              self.helper, '-sk', '/data'])
        return int(output.split()[0]) * 1024

    def free_volume_bytes(self):
        """Free space where Docker keeps its volumes, read from inside a container."""
        output = self.docker(['run', '--rm', '--network', 'none', *HELPER_MEMORY, '--user', '0:0',
                              '--entrypoint', 'df', '--mount', 'type=volume,dst=/data',
                              self.helper, '-Pk', '/data'])
        return int(output.decode().splitlines()[-1].split()[3]) * 1024

    def check_volume_users(self, volumes, services):
        owned = {self.ids[service] for service in services}
        for volume in volumes:
            self.docker(['volume', 'inspect', volume])
            users = self.docker(['ps', '-q', '--no-trunc', '--filter', 'volume=' + volume]).decode().split()
            others = sorted(set(users) - owned)
            if others:
                names = [item.get('Name', '').lstrip('/') for item in json.loads(self.docker(['inspect', *others]))]
                raise ValueError('the volume ' + volume + ' has a running writer outside this deployment: '
                                 + ', '.join(names))

    def stop(self, services):
        if services:
            self.stopped = {*self.stopped, *services}
            self.docker(['stop', '--time', '60', *[self.ids[s] for s in services]])

    def assert_stopped(self, services):
        states = json.loads(self.docker(['inspect', *[self.ids[s] for s in services]]))
        if any(c['State']['Running'] or c['State']['Restarting'] for c in states):
            raise RuntimeError('writer still running; refusing data overwrite')

    def start(self, services):
        # Keep existing container/image/identity bindings. Do not recreate from
        # potentially changed tags or run init jobs during recovery.
        if not services:
            return
        self.stopped = set(self.stopped) - set(services)
        remaining = set(services)
        for tier in ({'db', 'ch-server', 'rustfs', 'kafka', 'lakekeeper-db'},
                     {'lakekeeper', 'app'}, remaining.copy()):
            selected = sorted(remaining & tier)
            if selected:
                self.docker(['start', *[self.ids[s] for s in selected]])
                self.wait_healthy(selected)
                remaining.difference_update(selected)

    def wait_healthy(self, services):
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            states = json.loads(self.docker(['inspect', *[self.ids[s] for s in services]]))
            if all(c['State']['Running'] and c['State'].get('Health', {}).get('Status', 'healthy') == 'healthy'
                   for c in states):
                return
            time.sleep(2)
        raise RuntimeError('; '.join(['services did not recover healthy within 180 seconds',
                                      *self.killed_services()]))

    def killed_services(self):
        """A sentence for each service that was killed. What failed because of it says something else."""
        found = []
        try:
            for container in self.containers():
                service = container['Config']['Labels'][LABEL + 'service']
                state, again = container['State'], container.get('RestartCount')
                if state.get('OOMKilled'):
                    what = 'was killed for lack of memory'
                elif service in self.stopped:
                    continue  # Our own stop also ends a slow service with 137.
                elif state.get('ExitCode') == 137:
                    what = 'was killed (exit code 137), most likely for lack of memory'
                elif again:
                    what = 'ended by itself, and Docker has started it again ' + str(again) + ' times so far'
                else:
                    continue
                found.append('the service ' + service + ' ' + what)
        except (RuntimeError, ValueError, KeyError):
            pass  # The first error matters more.
        return found

    def volume_command(self, volume, root, command):
        self.docker(['run', '--rm', '--network', 'none', '--read-only', *HELPER_MEMORY,
                     '--user', '0:0', '--entrypoint', 'sh',
                     '--mount', 'type=volume,src=' + volume + ',dst=/data',
                     '--mount', 'type=bind,src=' + str(root) + ',dst=/backup,readonly',
                     self.helper, '-c', command])

    def archive_volume(self, volume, archive):
        """Copy one stopped volume into a compressed archive and return its full size.

        The bytes come through this process, so the destination needs to be
        writable only for the person running the backup, not for Docker.
        """
        command = ['docker', 'run', *NO_LOG, '--rm', '--network', 'none', '--read-only', *HELPER_MEMORY,
                   '--user', '0:0', '--entrypoint', 'tar',
                   '--mount', 'type=volume,src=' + volume + ',dst=/data,readonly',
                   self.helper, '-cf', '-', '-C', '/data', '.']
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
            try:
                with archive.open('xb') as target:
                    size = compress(process.stdout, target)
                    target.flush()
                    os.fsync(target.fileno())
            except BaseException:
                process.kill()
                raise
            if process.wait():
                raise RuntimeError('could not read volume ' + volume + killed(process.returncode))
        return size

    def extract_volume(self, volume, archive):
        try:
            self.volume_command(volume, archive.parent,
                                'find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + && '
                                'tar -xzpf ' + shlex.quote('/backup/' + archive.name) + ' -C /data')
        except RuntimeError as error:
            raise RuntimeError('could not write all of volume ' + volume + (
                killed(137) if killed(137) in str(error) else
                '; check the free disk space where Docker keeps its data')) from None


def compress_block(chunk):
    """ClickHouse has compressed most event data already. Doing it again only costs time."""
    middle = len(chunk) // 2
    sample = chunk[middle:middle + 65536]
    worth_it = len(gzip.compress(sample, 1)) < len(sample) * 0.95
    return gzip.compress(chunk, 1 if worth_it else 0)


def compress(source, target, workers=4):
    """Write source as gzip, several blocks at a time, because services wait for it."""
    size = 0
    with ThreadPoolExecutor(workers) as pool:
        waiting = deque()
        while True:
            chunk = source.read(CHUNK)
            size += len(chunk)
            if chunk:
                # Joined gzip blocks are one valid gzip file.
                waiting.append(pool.submit(compress_block, chunk))
            while waiting and (not chunk or len(waiting) > workers):
                target.write(waiting.popleft().result())
            if not chunk:
                return size


def image_identity(image):
    labels = image['Config'].get('Labels') or {}
    layers = json.dumps(image['RootFS']['Layers']).encode()
    return {'id': image['Id'], 'layers': hashlib.sha256(layers).hexdigest(),
            'version': labels.get('org.opencontainers.image.version', ''),
            'revision': labels.get('org.opencontainers.image.revision', '')}
