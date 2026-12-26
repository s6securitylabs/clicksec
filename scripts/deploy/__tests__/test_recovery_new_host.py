"""Building an install from a backup: what is refused, rewritten and compared."""
import copy
import errno
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import socket
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import recovery
import recovery_docker
import recovery_events
import recovery_new_host as new_host
from recovery_manifest import KEYSTORE, validate_keys, validate_new_host_facts
from recovery_status import BackupStatus

IMAGE = 'sha256:' + 'a' * 64


def record():
    """A small install: an app with keys and a certificate, and two databases."""
    def service(*mounts):
        return {'image': IMAGE, 'environment': [], 'entrypoint': None, 'command': None,
                'mounts': list(mounts)}

    def volume(name, target):
        return {'Type': 'volume', 'Name': name, 'Destination': target, 'RW': True}

    services = {
        'app': service(volume('old_keys', KEYSTORE),
                       {'Type': 'bind', 'Source': '/srv/old/ca.pem', 'Destination': '/run/ca.pem',
                        'RW': False, 'sha256': 'c' * 64},
                       {'Type': 'bind', 'Source': '/dev/null', 'Destination': '/run/secrets/runner',
                        'RW': False}),
        'db': service(volume('old_db', '/data/db'), volume('f' * 64, '/data/configdb')),
        'ch-server': service(volume('old_ch', '/var/lib/clickhouse')),
    }
    app = {'image': 'app:tag', 'build': {'context': '.'}, 'networks': {'internal': None},
           'environment': {'FRONTEND_URL': 'https://old.example.com'},
           'ports': [{'target': 8080, 'published': '8080', 'host_ip': '127.0.0.1'}],
           'secrets': [{'source': 'runner'}],
           'depends_on': {'db': {'condition': 'service_healthy'}, 'gone': {'condition': 'service_started'}}}
    return {
        'version': 3, 'created': '20261224T000000000000Z',
        'deployment': {
            'project': 'old', 'services': services, 'running': sorted(services),
            'compose': {'name': 'old', 'services': {'app': app, 'db': {'image': 'db'}, 'ch-server': {'image': 'ch'}},
                        'networks': {'internal': {'name': 'old_internal', 'ipam': {}}},
                        'volumes': {'keys': {'name': 'old_keys'}, 'db': {'name': 'old_db'},
                                    'ch': {'name': 'old_ch'}},
                        'secrets': {'runner': {'name': 'old_runner', 'file': '/dev/null'}}}},
        'images': {name: {'id': IMAGE, 'reference': name + ':1', 'layers': 'b' * 64,
                          'version': '1.0.0', 'revision': 'd' * 40} for name in services},
        'volumes': {'old_keys': 'volume-0.tar.gz', 'old_db': 'volume-1.tar.gz',
                    'old_ch': 'volume-2.tar.gz', 'f' * 64: 'volume-3.tar.gz'},
        'volume_bytes': {'old_keys': 1, 'old_db': 1, 'old_ch': 1, 'f' * 64: 1},
        'configuration_files': {'/srv/old/ca.pem': 'configuration-0'},
        'configuration_access': {'/srv/old/ca.pem': [0o644, 0, 0]},
        'contents': {'database': None, 'events': None}, 'secret_key_ids': [],
    }


class DefinitionTests(unittest.TestCase):
    def build(self, **options):
        manifest = record()
        return new_host.build_definition(manifest, 'new', Path('/new'),
                                         dict.fromkeys(manifest['images'], IMAGE), 'id', **options)

    def test_nothing_points_at_the_original_install(self):
        definition, volumes, settings = self.build()
        text = json.dumps(definition)
        for old in ('old_', '/srv/old', 'app:tag', '"build"'):
            self.assertNotIn(old, text)
        self.assertEqual(settings, {'/srv/old/ca.pem': Path('/new/settings/configuration-0-ca.pem')})
        self.assertEqual(definition['services']['app']['image'], IMAGE)
        self.assertNotIn('gone', definition['services']['app']['depends_on'])

    def test_a_volume_without_a_name_in_the_settings_is_kept(self):
        definition, volumes, _ = self.build()
        self.assertEqual(volumes['f' * 64]['name'], 'new_restored_db_1')
        self.assertIn({'type': 'volume', 'source': 'restored_db_1', 'target': '/data/configdb',
                       'read_only': False}, definition['services']['db']['volumes'])

    def test_isolated_has_no_ports_and_no_way_out(self):
        definition, _, _ = self.build(isolated=True)
        self.assertTrue(all(n['internal'] for n in definition['networks'].values()))
        self.assertFalse(any(s.get('ports') for s in definition['services'].values()))

    def test_only_the_published_ports_are_open_and_the_address_changes(self):
        ports = new_host.parse_publish(['app:8080=127.0.0.1:18080'])
        definition, _, _ = self.build(publish=ports, address='https://new.example.com')
        self.assertEqual(definition['services']['app']['ports'][0]['published'], '18080')
        self.assertEqual(definition['services']['app']['environment']['FRONTEND_URL'],
                         'https://new.example.com')
        with self.assertRaisesRegex(ValueError, 'not in the backup'):
            self.build(publish={'other': []})
        with self.assertRaisesRegex(ValueError, 'must look like'):
            new_host.parse_publish(['8080:80'])


class RefusalTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.target = Path(temporary.name) / 'install'
        self.host = new_host.NewHost('new', self.target)
        self.calls = []

    def answer(self, answers):
        def docker(args, **_):
            self.calls.append(args)
            for words, value in answers.items():
                if all(word in args for word in words):
                    return value
            return b''
        self.host.docker = docker

    def test_existing_volumes_or_files_are_never_overwritten(self):
        volumes = {'old_db': {'name': 'new_db'}}
        self.answer({('volume', 'ls'): b'new_db\n'})
        with self.assertRaisesRegex(ValueError, 'nothing was changed'):
            new_host.refuse_existing(self.host, volumes)
        self.answer({})
        new_host.refuse_existing(self.host, volumes)
        self.target.mkdir()
        (self.target / 'anything').write_text('mine')
        with self.assertRaisesRegex(ValueError, 'not empty'):
            new_host.refuse_existing(self.host, volumes)

    def test_wrong_release_names_both_versions(self):
        image = {'Id': IMAGE, 'RootFS': {'Layers': ['other']}, 'Config': {'Labels': {
            'org.opencontainers.image.version': '2.0.0', 'org.opencontainers.image.revision': 'e' * 40}}}
        self.answer({('image', 'inspect'): json.dumps([image]).encode()})
        with self.assertRaisesRegex(ValueError, r'needs app:1 1\.0\.0 dddddddd, this host has 2\.0\.0 eeeeeeee'):
            new_host.choose_images(self.host, record())

    def test_the_same_layers_are_accepted_under_another_id(self):
        manifest = record()
        image = {'Id': 'sha256:' + '9' * 64, 'RootFS': {'Layers': ['x']}, 'Config': {}}
        for item in manifest['images'].values():
            item['layers'] = hashlib.sha256(b'["x"]').hexdigest()
        self.answer({('image', 'inspect'): json.dumps([image]).encode()})
        self.assertEqual(set(new_host.choose_images(self.host, manifest).values()), {image['Id']})

    def test_too_little_space_and_a_used_port_are_refused(self):
        self.host.free_volume_bytes = lambda: 3
        with self.assertRaisesRegex(ValueError, 'not enough free space'):
            new_host.check_space(self.host, record())
        with socket.socket() as busy:
            busy.bind(('127.0.0.1', 0))
            busy.listen()
            port = {'published': str(busy.getsockname()[1]), 'host_ip': '127.0.0.1'}
            with self.assertRaisesRegex(ValueError, 'cannot be used here'):
                new_host.check_ports({'services': {'app': {'ports': [port]}}})

    def test_only_an_unfinished_restore_can_be_discarded(self):
        self.answer({})
        with self.assertRaisesRegex(ValueError, 'no unfinished restore'):
            new_host.discard_unfinished(self.host)
        self.target.mkdir()
        state = {'state': 'complete', 'project': 'new', 'restoreId': 'mine'}
        new_host.write_json(self.target / new_host.STATE, state)
        with self.assertRaisesRegex(ValueError, 'nothing removed'):
            new_host.discard_unfinished(self.host)
        self.assertEqual(self.calls, [])
        new_host.write_json(self.target / new_host.STATE, {**state, 'state': 'copying'})
        self.answer({('volume', 'ls', 'label=' + new_host.LABEL + '=mine'): b'new_db\n'})
        new_host.discard_unfinished(self.host)
        self.assertIn(['volume', 'rm', 'new_db'], self.calls)
        self.assertFalse(self.target.exists())


class ManifestTests(unittest.TestCase):
    def keys(self, files, needed=()):
        manifest = record()
        manifest['secret_key_ids'] = list(needed)
        listed = {'keys': [{'id': 'one', 'state': 'active', 'privateFile': 'one.key', 'publicFile': 'one.pub'}]}
        with tempfile.TemporaryDirectory() as temporary:
            with tarfile.open(Path(temporary) / 'volume-0.tar.gz', 'w:gz') as archive:
                for name in files:
                    data = json.dumps(listed).encode()
                    member = tarfile.TarInfo('./' + name)
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
            validate_keys(Path(temporary), manifest)

    def test_every_needed_key_must_be_present(self):
        self.keys(['manifest.json', 'one.key', 'one.pub'], ['one'])
        for files, needed in ((['manifest.json', 'one.pub'], []), ([], []),
                              (['manifest.json', 'one.key', 'one.pub'], ['two'])):
            with self.subTest(files=files), self.assertRaisesRegex(ValueError, 'missing from the backup'):
                self.keys(files, needed)

    def test_new_host_facts_are_required(self):
        validate_new_host_facts(record())
        for key in ('images', 'volume_bytes', 'configuration_access', 'secret_key_ids'):
            broken = record()
            del broken[key]
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate_new_host_facts(broken)


class CompareTests(unittest.TestCase):
    def test_differences_are_named_without_values(self):
        before = {'a': {'rows': 1, 'hash': 'x'}, 'b': {'rows': 2, 'hash': 'y'}, 'c': {'rows': 3, 'hash': 'z'}}
        self.assertEqual(new_host.compare(before, copy.deepcopy(before)), [])
        after = {'a': {'rows': 1, 'hash': 'changed'}, 'b': {'rows': 1, 'hash': 'y'}, 'd': {'rows': 0}}
        self.assertEqual(new_host.compare(before, after), [
            'a has the same number of rows but different contents',
            'b has 1 rows, not 2', 'c is missing', 'd is extra'])

    def test_a_volume_that_cannot_be_written_is_named(self):
        host = new_host.NewHost('new', Path('/copy'))
        host.helper = 'image'
        host.docker = lambda *_args, **_options: (_ for _ in ()).throw(RuntimeError('run'))
        with self.assertRaisesRegex(RuntimeError, 'volume new_db; check the free disk space'):
            host.extract_volume('new_db', Path('/backup/volume-0.tar.gz'))

    def test_only_the_comparison_keeps_expired_records(self):
        definition = {'services': {'ch-server': {'volumes': [{'type': 'volume'}]},
                                   'db': {'command': ['mongod', '--port', '1']}}}
        checking = new_host.as_it_was(definition, Path('/copy'))
        self.assertEqual(checking['services']['ch-server']['volumes'][1], {
            'type': 'bind', 'source': '/copy/no-merges.xml', 'read_only': True,
            'target': '/etc/clickhouse-server/config.d/zz-clicksec-no-merges.xml'})
        self.assertEqual(checking['services']['db']['command'],
                         ['mongod', '--port', '1', '--setParameter', 'ttlMonitorEnabled=false'])
        self.assertEqual(definition['services']['ch-server']['volumes'], [{'type': 'volume'}])
        self.assertEqual(definition['services']['db']['command'], ['mongod', '--port', '1'])
        self.assertIn('<max_number_of_merges_with_ttl_in_pool>0<', recovery_events.NO_MERGES)

    def test_every_stored_table_is_hashed_and_views_are_not(self):
        asked = []

        def execute(service, command, environment):
            asked.append(command[-1])
            if 'system.tables' in command[-1]:
                return b'\n'.join(json.dumps({'database': 'd', 'name': name, 'engine': engine,
                                              'definition': '1'}).encode()
                                  for name, engine in [('logs`x', 'MergeTree'), ('v', 'MaterializedView')])
            return b'5\t99\n'

        self.assertEqual(recovery_events.contents(execute), {
            'd.logs`x': {'definition': '1', 'rows': 5, 'hash': '99'}, 'd.v': {'definition': '1'}})
        self.assertEqual(len(asked), 2)
        self.assertIn('`logs\\`x`', asked[1])


class CopyTests(unittest.TestCase):
    def test_blocks_compressed_side_by_side_are_one_normal_archive(self):
        data = os.urandom(3000) * 50
        target = io.BytesIO()
        with patch.object(recovery_docker, 'CHUNK', 1000):
            size = recovery_docker.compress(io.BytesIO(data), target)
        self.assertEqual(size, len(data))
        self.assertEqual(gzip.decompress(target.getvalue()), data)

    def test_a_full_disk_is_an_error(self):
        class Full:
            def write(self, _data):
                raise OSError(errno.ENOSPC, 'No space left on device')
        with self.assertRaises(OSError):
            recovery_docker.compress(io.BytesIO(b'x' * 10), Full())


class StatusTests(unittest.TestCase):
    def test_a_failure_keeps_the_last_good_time_and_names_only_the_step(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'status' / 'backup-status.json'
            status = BackupStatus(path)
            status.running()
            running = json.loads(path.read_text())
            self.assertEqual((running['state'], running['lastGoodAt'], running['finishedAt']),
                             ('running', None, None))
            status.ok(10)
            good = json.loads(path.read_text())
            self.assertEqual((good['state'], good['sizeBytes']), ('ok', 10))
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)

            def broken(_deployment, _output, progress):
                progress.start('copying the volumes')
                raise RuntimeError('password=secret /private/path')
            with patch('recovery.backup', broken), self.assertRaises(RuntimeError):
                recovery.backup_with_status(None, Path(temporary), BackupStatus(path))
            failed = json.loads(path.read_text())
            self.assertEqual((failed['state'], failed['failedStep'], failed['lastGoodAt']),
                             ('failed', 'copying the volumes', good['lastGoodAt']))
            self.assertNotIn('secret', path.read_text())
            with patch('recovery.backup', broken), \
                    patch.object(BackupStatus, 'failed', side_effect=OSError(errno.ENOSPC, 'full')), \
                    self.assertRaisesRegex(RuntimeError, 'password'):
                recovery.backup_with_status(None, Path(temporary), BackupStatus(path))


if __name__ == '__main__':
    unittest.main()
