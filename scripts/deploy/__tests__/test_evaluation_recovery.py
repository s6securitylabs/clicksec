"""Recovery from the files of the evaluation package alone, with a stand-in for Docker."""
import ast
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import uuid

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
import evaluation_bundle as bundle
import evaluation_install as installer
from test_evaluation_install import compose

# A `docker` program that knows the calls of recovery and refuses all others.
STAND_IN = '''#!PYTHON
import json, os, sys
from pathlib import Path
root = Path(os.environ['STAND_IN']); arguments = sys.argv[1:]
state = json.loads((root / 'state.json').read_text()); containers = state['containers']
with (root / 'calls').open('a') as calls:
    calls.write(arguments[0] + '\\n')
running = lambda name: next(c for c in containers if c['Id'] == name)['State']['Running']
kind, rest = arguments[0], arguments[1:]
last = rest[-1]
if kind == 'ps':
    volume = next((a[7:] for a in rest if a.startswith('volume=')), None)
    print(*[c['Id'] for c in containers
            if ('-aq' in rest or c['State']['Running'])
            and (volume is None or any(m.get('Name') == volume for m in c['Mounts']))])
elif kind == 'inspect' and rest[0] == '--format':
    print(next(c for c in containers if c['Id'] == last)['Image'])
elif kind == 'inspect':
    print(json.dumps([c for c in containers if c['Id'] in rest]))
elif arguments[:2] == ['image', 'inspect']:
    print(json.dumps([{'Id': last, 'Config': {'Labels': {}}, 'RootFS': {'Layers': ['one']}}]))
elif arguments[:2] == ['volume', 'inspect']:
    print('[]')
elif kind == 'compose' and 'config' in rest:
    print(json.dumps(state['compose']))
elif kind in ('stop', 'start'):
    for container in containers:
        if container['Id'] in rest:
            container['State']['Running'] = kind == 'start'
    (root / 'state.json').write_text(json.dumps(state))
elif kind == 'exec' and 'clickhouse-client' in rest and running('ch-server'):
    if 'system.merges' in last:
        print(0)
    elif 'system.tables' in last:
        print(json.dumps({'database': 'default', 'name': 'otel_logs', 'engine': 'MergeTree', 'definition': '1'}))
    elif 'cityHash64' in last:
        print('3\\t77')
    elif not last.startswith('SYSTEM'):
        sys.exit('unknown query')
elif kind == 'run':
    program = rest[rest.index('--entrypoint') + 1]
    volume = next((a.split('src=')[1].split(',')[0] for a in rest if a.startswith('type=volume')), None)
    if program == 'du':
        print('8 /data')
    elif program == 'tar':
        sys.stdout.flush()
        os.execvp('tar', ['tar', '-cf', '-', '-C', str(root / 'volumes' / volume), '.'])
    elif program == 'mongosh' and running('db') and 'container:db' in rest:
        print(json.dumps({'users': {'rows': 2, 'hash': 'a'}} if 'dbHash' in last else
                         [{'keyId': 'key-1', 'ciphertext': ''}] if 'pipelinesecrets' in last else True))
    else:
        sys.exit('unknown helper')
else:
    sys.exit('unknown call')
'''


def needed_programs(package):
    """The files of scripts/deploy that recovery.py uses, directly or through others."""
    waiting, found = ['recovery.py'], set()
    while waiting:
        name = waiting.pop()
        if name in found:
            continue
        found.add(name)
        # What the package holds counts: its installer has another name in the source.
        path = package / name if (package / name).is_file() else DEPLOY / name
        if path.suffix != '.py':
            continue
        for node in ast.walk(ast.parse(path.read_text())):
            names = ([alias.name + '.py' for alias in node.names] if isinstance(node, ast.Import)
                     else [str(node.module) + '.py'] if isinstance(node, ast.ImportFrom)
                     # A script that is read or started by its file name.
                     else [node.value] if isinstance(node, ast.Constant) and isinstance(node.value, str)
                     else [])
            waiting += [item for item in names
                        if '/' not in item and '\0' not in item and len(item) < 100
                        and Path(item).suffix and (DEPLOY / item).is_file()]
    return found


class PackagedRecoveryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.package = self.root / 'package'
        self.package.mkdir()
        # The package holds exactly the installer's FILES, so take the programs from there.
        for name in installer.FILES:
            source = DEPLOY / ('evaluation_install.py' if name == 'single_node_install.py' else name)
            if source.is_file():
                shutil.copyfile(source, self.package / name)
        self.programs = {path.name for path in self.package.iterdir()}
        self.project = 'clicksec-fixture-' + uuid.uuid4().hex[:12]
        self.addCleanup(lambda: Path('/tmp/clicksec-recovery-' + self.project + '.lock').unlink(missing_ok=True))

    def install(self):
        """Seven running services with one folder for each volume."""
        target = self.root / 'installed'
        target.mkdir()
        for name in ['installation.json', 'deployment.compose.json', 'preview-runner-auth']:
            (target / name).write_text('{}')
        definition = compose(self.root)
        definition['volumes'] = {name: {'name': self.project + '_' + name} for name in installer.VOLUMES}
        containers = []
        for service, value in definition['services'].items():
            mounts = []
            for mount in value['volumes']:
                item = {'Type': mount['type'], 'Destination': mount['target'], 'RW': mount['type'] == 'volume'}
                if mount['type'] == 'volume':
                    item['Name'] = self.project + '_' + mount['source']
                    folder = self.root / 'volumes' / item['Name']
                    folder.mkdir(parents=True)
                    (folder / 'data').write_text(mount['source'])
                else:
                    path = target / Path(mount['source']).name
                    path.write_text('synthetic settings')
                    item['Source'] = str(path)
                mounts.append(item)
            containers.append({'Id': service, 'Image': 'sha256:' + 'a' * 64, 'Mounts': mounts,
                               'Config': {'Labels': {'com.docker.compose.service': service, 'com.docker.compose.config-hash': 'h',
                                                     'com.docker.compose.container-number': '1'},
                                          'Image': 'sha256:' + 'a' * 64, 'Entrypoint': None, 'Cmd': [],
                                          'Env': ['MONGO_URI=mongodb://db/fixture'] if service == 'app' else []},
                               'State': {'Running': service != 'reference-mongo-init', 'Restarting': False}})
        keys = self.root / 'volumes' / (self.project + '_ref_pipeline_keys')
        (keys / 'private').write_text('made up')
        (keys / 'public').write_text('made up')
        (keys / 'manifest.json').write_text(json.dumps({'keys': [
            {'id': 'key-1', 'state': 'active', 'privateFile': 'private', 'publicFile': 'public'}]}))
        (self.root / 'state.json').write_text(json.dumps({'compose': definition, 'containers': containers}))
        tools = self.root / 'tools'
        tools.mkdir()
        (tools / 'docker').write_text(STAND_IN.replace('PYTHON', sys.executable, 1))
        (tools / 'docker').chmod(0o755)
        self.environment = {'PATH': str(tools) + ':/usr/bin:/bin', 'STAND_IN': str(self.root),
                            'CLICKSEC_PROJECT': self.project,
                            'CLICKSEC_COMPOSE_FILES': str(target / 'deployment.compose.json')}

    def recovery(self, *arguments):
        return subprocess.run([sys.executable, str(self.package / 'recovery.py'), *map(str, arguments)],
                              cwd=self.root, env=getattr(self, 'environment', {'PATH': '/usr/bin:/bin'}),
                              capture_output=True, text=True, timeout=60)

    def calls(self):
        return (self.root / 'calls').read_text().split()

    def running(self):
        return {item['Id'] for item in json.loads((self.root / 'state.json').read_text())['containers']
                if item['State']['Running']}

    def test_the_package_starts_without_the_source_beside_it(self):
        result = self.recovery('--help')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('restore', result.stdout)

    def test_the_package_lists_every_program_that_recovery_uses(self):
        self.assertEqual(needed_programs(self.package) - self.programs, set())

    def test_the_builder_copies_the_programs_that_the_installer_expects(self):
        copied = self.root / 'copied'
        copied.mkdir()
        bundle.copy_programs(DEPLOY.parents[1], copied)
        self.assertEqual({path.name: path.read_bytes() for path in copied.iterdir()},
                         {path.name: path.read_bytes() for path in self.package.iterdir()})

    def test_the_package_makes_a_backup_and_checks_that_it_can_go_back(self):
        self.install()
        before = self.running()
        result = self.recovery('backup', self.root / 'backups')
        self.assertEqual(result.returncode, 0, result.stderr)
        saved = Path(result.stdout.strip())
        manifest = json.loads((saved / 'manifest.json').read_text())
        self.assertEqual(set(manifest['deployment']['services']), installer.SERVICES)
        self.assertEqual({name.removeprefix(self.project + '_') for name in manifest['volumes']}, installer.VOLUMES)
        self.assertEqual(manifest['contents']['database'], {'users': {'rows': 2, 'hash': 'a'}})
        self.assertEqual(manifest['contents']['events']['default.otel_logs']['rows'], 3)
        self.assertEqual(manifest['secret_key_ids'], ['key-1'])
        archive = (saved / manifest['volumes'][self.project + '_ref_db_data']).read_bytes()
        with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as files:
            self.assertEqual(files.extractfile('./data').read(), b'ref_db_data')
        self.assertIn('stop', self.calls())
        self.assertEqual(self.running(), before)

        (self.root / 'calls').unlink()
        result = self.recovery('restore', saved, '--check')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('preflight passed', result.stderr)
        self.assertFalse({'stop', 'start'} & set(self.calls()))

        result = self.recovery('restore', saved, '--new-host', self.root / 'new', '--check')
        self.assertEqual(result.returncode, 1)
        self.assertIn('--new-host does not support the packaged single-node install', result.stderr)
        # The installer refuses a package folder that holds anything else.
        self.assertEqual({path.name for path in self.package.iterdir()}, self.programs)


if __name__ == '__main__':
    unittest.main()
