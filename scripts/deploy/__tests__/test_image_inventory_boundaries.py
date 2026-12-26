import base64
from io import BytesIO
import json
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
from release_bundle import inspect_image_dependencies


class InventoryBoundaryTests(unittest.TestCase):
    def test_sensitive_paths_are_excluded_before_read_and_notice_bytes_survive(self):
        contents = {'app/node_modules/example/LICENSE': b'notice\xff',
                    'app/node_modules/example/credentials/LICENSE': b'private',
                    'root/node_modules/example/LICENSE': b'private',
                    'app/node_modules/example/.ssh/LICENSE': b'private'}
        members = []
        for name, content in contents.items():
            member = tarfile.TarInfo(name)
            member.size = len(content)
            members.append(member)
        class Archive:
            def __enter__(self): return self
            def __exit__(self, *_): pass
            def __iter__(self): return iter(members)
            def extractfile(self, member):
                if contents[member.name] == b'private':
                    raise AssertionError('excluded metadata must never be read')
                return BytesIO(contents[member.name])
        class Process:
            stdout = BytesIO()
            def wait(self): return 0
            def poll(self): return 0
        with tempfile.TemporaryDirectory() as directory, \
                patch('release_bundle._docker', side_effect=[b'8' * 64, b'', b'', b'']) as docker, \
                patch('release_bundle.subprocess.Popen', return_value=Process()), \
                patch('release_bundle.tarfile.open', return_value=Archive()):
            result = inspect_image_dependencies('sha256:' + '7' * 64, Path(directory))
        self.assertEqual(base64.b64decode(result['licenseTexts'][0]['contentBase64']), b'notice\xff')
        create = docker.call_args_list[0].args[0]
        self.assertIn('--read-only', create)
        self.assertIn('ALL', create)
        self.assertEqual(docker.call_args_list[-1].args[0][0:3], ['container', 'ls', '--all'])

    def test_cleanup_claim_is_refused_when_owned_container_remains(self):
        data = BytesIO()
        with tarfile.open(fileobj=data, mode='w'): pass
        data.seek(0)
        class Process:
            stdout = data
            def wait(self): return 0
            def poll(self): return 0
        with tempfile.TemporaryDirectory() as directory, \
                patch('release_bundle._docker', side_effect=[b'8' * 64, b'', b'', b'8' * 64]), \
                patch('release_bundle.subprocess.Popen', return_value=Process()):
            with self.assertRaisesRegex(RuntimeError, 'cleanup'):
                inspect_image_dependencies('sha256:' + '7' * 64, Path(directory))


if __name__ == '__main__': unittest.main()
