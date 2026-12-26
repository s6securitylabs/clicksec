import importlib.util
from io import BytesIO
import json
from pathlib import Path
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('publication_metadata', Path(__file__).parents[1] / 'clicksec-publication-metadata.py')
metadata = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metadata)


class PublicationMetadataTests(unittest.TestCase):
    def collect_with_fake_docker(self, destination, removal_code=0, volume_code=1,
                                 volume_stderr=None, parse_failure=None, children=None):
        image = 'sha256:' + '1' * 64
        container = '2' * 64
        volume = 'owned-volume'
        children = [] if children is None else children

        def run(command, **kwargs):
            operation = command[1:3]
            stdout, stderr, code = b'', b'', 0
            if operation == ['image', 'inspect']:
                stdout = (image + ' linux/amd64\n').encode()
            elif command[1] == 'create':
                stdout = (container + '\n').encode()
            elif command[1] == 'inspect':
                stdout = (volume + '\n').encode()
            elif operation == ['rm', '-v']:
                code, stderr = removal_code, b'owned container removal failed' if removal_code else b''
            elif operation == ['volume', 'inspect']:
                code = volume_code
                stdout = (volume + '\n').encode() if code == 0 else b''
                stderr = volume_stderr if volume_stderr is not None else (
                    f'Error response from daemon: get {volume}: no such volume\n'.encode())
            else:
                self.fail(f'unexpected mocked Docker operation: {command}')
            return subprocess.CompletedProcess(command, code, stdout, stderr)

        class CopyProcess:
            def __init__(self):
                self.pid = 4321 + len(children)
                archive = BytesIO()
                with tarfile.open(fileobj=archive, mode='w'):
                    pass
                archive.seek(0)
                self.stdout = archive
                self.returncode = None
                self.wait_calls = 0
                children.append(self)

            def poll(self):
                return self.returncode

            def wait(self):
                self.wait_calls += 1
                self.returncode = 0
                return self.returncode

        def popen(command, **kwargs):
            self.assertEqual(command[:2], ['docker', 'cp'])
            return CopyProcess()

        with patch.object(metadata.subprocess, 'run', side_effect=run), \
             patch.object(metadata.subprocess, 'Popen', side_effect=popen):
            if parse_failure is None:
                result = metadata.collect_image_notices(image, destination)
            else:
                with patch.object(metadata, 'read_notices', side_effect=parse_failure):
                    result = metadata.collect_image_notices(image, destination)
        return result, children

    def test_removal_failure_retains_final_receipt_and_raises(self):
        with TemporaryDirectory() as directory:
            destination = Path(directory) / 'notices'
            with self.assertRaisesRegex(RuntimeError, 'local Docker metadata operation failed'):
                self.collect_with_fake_docker(destination, removal_code=1)
            result = json.loads((destination / 'notices.json').read_text())
            self.assertEqual(result['status'], 'CLEANUP_FAILED')
            self.assertEqual(result['cleanupStatus'], 'FAILED')
            self.assertFalse(result['containerRemoved'])
            self.assertFalse(result['anonymousVolumesRemoved'])
            self.assertEqual(result['receipts'][-1]['command'][1:3], ['rm', '-v'])
            self.assertEqual(result['receipts'][-1]['exit'], 1)
            self.assertEqual(result['receipts'][-1]['stderr'], 'owned container removal failed')

    def test_uncertain_volume_inspection_fails_closed_with_receipts(self):
        for diagnostic in [b'Cannot connect to the Docker daemon', b'permission denied',
                           b'Error response from daemon: get another-volume: no such volume',
                           b'Error response from daemon: get owned-volume: no such volume\npermission denied']:
            with self.subTest(diagnostic=diagnostic), TemporaryDirectory() as directory:
                destination = Path(directory) / 'notices'
                with self.assertRaisesRegex(RuntimeError, 'volume removal could not be verified'):
                    self.collect_with_fake_docker(destination, volume_stderr=diagnostic)
                result = json.loads((destination / 'notices.json').read_text())
                self.assertEqual(result['status'], 'CLEANUP_FAILED')
                self.assertTrue(result['containerRemoved'])
                self.assertFalse(result['anonymousVolumesRemoved'])
                self.assertEqual(result['volumeCleanupChecks'][0]['status'], 'UNKNOWN')
                receipt = result['receipts'][result['volumeCleanupChecks'][0]['receiptIndex']]
                self.assertEqual(receipt['exit'], 1)
                self.assertEqual(receipt['stderr'], diagnostic.decode())

    def test_explicit_owned_volume_absence_succeeds(self):
        for diagnostic in [b'Error response from daemon: get owned-volume: no such volume\n',
                           b'Error: No such volume: owned-volume\n']:
            with self.subTest(diagnostic=diagnostic), TemporaryDirectory() as directory:
                destination = Path(directory) / 'notices'
                result, children = self.collect_with_fake_docker(destination, volume_stderr=diagnostic)
                persisted = json.loads((destination / 'notices.json').read_text())
                self.assertEqual(result, persisted)
                self.assertEqual(result['status'], 'COLLECTED_WITH_EXPLICIT_GAPS')
                self.assertEqual(result['cleanupStatus'], 'COMPLETE')
                self.assertTrue(result['anonymousVolumesRemoved'])
                self.assertEqual(result['volumeCleanupChecks'][0]['status'], 'REMOVED')
                self.assertEqual(len(children), len(metadata.ROOTS))
                self.assertTrue(all(child.wait_calls and child.stdout.closed for child in children))

    def test_present_owned_volume_fails_closed(self):
        with TemporaryDirectory() as directory:
            destination = Path(directory) / 'notices'
            with self.assertRaisesRegex(RuntimeError, 'volume removal could not be verified'):
                self.collect_with_fake_docker(destination, volume_code=0, volume_stderr=b'')
            result = json.loads((destination / 'notices.json').read_text())
            self.assertFalse(result['anonymousVolumesRemoved'])
            self.assertEqual(result['volumeCleanupChecks'][0]['status'], 'PRESENT')

    def test_parse_failure_reaps_child_and_retains_exit_receipt(self):
        with TemporaryDirectory() as directory:
            destination = Path(directory) / 'notices'
            children = []
            failure = ValueError('license file exceeds explicit bound')
            with self.assertRaises(ValueError) as raised:
                self.collect_with_fake_docker(destination, parse_failure=failure, children=children)
            self.assertIs(raised.exception, failure)
            self.assertEqual(len(children), 1)
            self.assertGreater(children[0].wait_calls, 0)
            self.assertTrue(children[0].stdout.closed)
            result = json.loads((destination / 'notices.json').read_text())
            self.assertEqual(result['status'], 'COLLECTION_FAILED')
            self.assertEqual(result['cleanupStatus'], 'COMPLETE')
            self.assertNotIn('activeChild', result)
            copies = [receipt for receipt in result['receipts'] if receipt['command'][1] == 'cp']
            self.assertEqual(len(copies), 1)
            self.assertEqual(copies[0]['exit'], 0)
            self.assertEqual(copies[0]['pid'], 4321)
            self.assertEqual(copies[0]['parseFailure'], {
                'type': 'ValueError', 'message': 'license file exceeds explicit bound'})

    def test_collection_exception_preserved_when_cleanup_also_fails(self):
        with TemporaryDirectory() as directory:
            destination = Path(directory) / 'notices'
            failure = ValueError('license file exceeds explicit bound')
            with self.assertRaises(ValueError) as raised:
                self.collect_with_fake_docker(destination, removal_code=1, parse_failure=failure)
            self.assertIs(raised.exception, failure)
            result = json.loads((destination / 'notices.json').read_text())
            self.assertEqual(result['status'], 'COLLECTION_FAILED')
            self.assertEqual(result['cleanupStatus'], 'FAILED')
            self.assertFalse(result['containerRemoved'])
            self.assertEqual(result['cleanupFailure']['type'], 'RuntimeError')

    def test_allowlist_rejects_config_credentials_traversal_and_unknown_roots(self):
        for root, name in [('/usr/share/doc', 'doc/mongodb-org-server/copyright'),
                           ('/usr/share/licenses', 'licenses/clickhouse/LICENSE'),
                           ('/licenses', 'licenses/collector/NOTICE'),
                           ('/usr/share/common-licenses', 'common-licenses/GPL-2')]:
            self.assertTrue(metadata.allowed_notice(root, name))
        for root, name in [('/etc', 'etc/LICENSE'), ('/usr/share/doc', '/doc/a/LICENSE'),
                           ('/usr/share/doc', 'doc/../LICENSE'), ('/usr/share/doc', 'doc/.env/LICENSE'),
                           ('/usr/share/doc', 'doc/private/LICENSE'), ('/usr/share/doc', 'doc/auth/LICENSE'),
                           ('/usr/share/doc', 'doc/a/config.json'), ('/usr/share/doc', 'doc/a/README'),
                           ('/usr/share/doc', 'other/LICENSE')]:
            self.assertFalse(metadata.allowed_notice(root, name))

    def test_archive_reads_only_allowlisted_regular_license_content(self):
        data = BytesIO()
        with tarfile.open(fileobj=data, mode='w') as archive:
            for name, content in [('doc/mongo/copyright', b'Exact\xffnotice\n'),
                                  ('doc/.env/LICENSE', b'forbidden'),
                                  ('doc/mongo/config.json', b'forbidden')]:
                member = tarfile.TarInfo(name)
                member.size = len(content)
                archive.addfile(member, BytesIO(content))
            link = tarfile.TarInfo('doc/alias/copyright')
            link.type = tarfile.SYMTYPE
            link.linkname = '/etc/shadow'
            archive.addfile(link)
        data.seek(0)
        original = tarfile.TarFile.extractfile
        def guarded(archive, member):
            self.assertEqual(member.name, 'doc/mongo/copyright')
            return original(archive, member)
        with patch.object(tarfile.TarFile, 'extractfile', guarded):
            notices, links = metadata.read_notices(data, '/usr/share/doc')
        self.assertEqual(notices[0]['content'], b'Exact\xffnotice\n')
        self.assertEqual(len(notices), 1)
        self.assertEqual(links[0]['status'], 'UNRESOLVED_LINK')

    def test_oversized_license_refused_before_content_read(self):
        data = BytesIO()
        with tarfile.open(fileobj=data, mode='w') as archive:
            member = tarfile.TarInfo('doc/a/LICENSE')
            member.size = 8
            archive.addfile(member, BytesIO(b'12345678'))
        data.seek(0)
        with patch.object(metadata, 'LIMIT', 4):
            with patch.object(tarfile.TarFile, 'extractfile', side_effect=AssertionError('must not read')):
                with self.assertRaisesRegex(ValueError, 'bound'):
                    metadata.read_notices(data, '/usr/share/doc')

    def test_inventory_input_name_refused_before_file_read(self):
        with patch.object(Path, 'read_text', side_effect=AssertionError('must not read')):
            with self.assertRaisesRegex(ValueError, 'dependency-inventory.json'):
                metadata.read_inventory('.env')

    def test_tag_refused_without_docker(self):
        with patch.object(metadata.subprocess, 'run', side_effect=AssertionError('must not call Docker')):
            with self.assertRaisesRegex(ValueError, 'exact local image'):
                metadata.collect_image_notices('mongo:latest', '/unused')

    def test_go_replacements_and_stdlib_use_encoded_versions(self):
        binary = {'path': 'otelcol-contrib', 'toolchain': 'go1.26.8',
                  'buildInfo': '\tmod\texample.org/app\t(devel)\n\tdep\texample.org/lib\tv1.0.0\th1:x\n\t=>\texample.org/patched\tv1.2.3\th1:y\n'}
        image = {'imageId': 'sha256:' + '1' * 64, 'nodePackages': [], 'osPackages': [], 'goBinaries': [binary]}
        result = metadata.inventory_purls(image)
        self.assertEqual(result['uniquePurls'], ['pkg:golang/example.org/patched@v1.2.3', 'pkg:golang/stdlib@1.26.8'])
        self.assertEqual(len(result['omitted']), 1)
        binary['buildInfo'] = '\t=>\texample.org/patched\tv1.2.3\n'
        with self.assertRaisesRegex(ValueError, 'without original'):
            metadata.go_modules(binary)

    def test_purls_deduplicate_without_losing_path_binding_and_escape_fields(self):
        image = {'imageId': 'sha256:' + '1' * 64,
                 'nodePackages': [{'path': p, 'name': '@scope/pkg', 'version': '1.0.0'} for p in ['a/package.json', 'b/package.json']],
                 'goBinaries': [], 'osPackages': [{'path': 'var/lib/dpkg/status', 'packages': [
                     {'name': 'libx', 'version': '2:1.0+deb1', 'architecture': 'amd64', 'status': 'install ok installed'},
                     {'name': 'absent', 'version': '1', 'status': 'deinstall ok config-files'}]}]}
        result = metadata.inventory_purls(image)
        self.assertEqual(len(result['rows']), 3)
        self.assertEqual(len(result['uniquePurls']), 2)
        self.assertIn('pkg:npm/%40scope/pkg@1.0.0', result['uniquePurls'])
        self.assertIn('pkg:deb/ubuntu/libx@2%3A1.0%2Bdeb1?arch=amd64', result['uniquePurls'])
        image['nodePackages'][0]['version'] = 'bad\nversion'
        with self.assertRaisesRegex(ValueError, 'unsafe'):
            metadata.inventory_purls(image)


if __name__ == '__main__':
    unittest.main()
