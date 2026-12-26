import hashlib
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('candidate_ci', Path(__file__).parents[1] / 'clicksec-candidate-ci.py')
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)


class CandidateCITests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.repo = self.base / 'repo'
        self.repo.mkdir()
        self.env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}
        self.git('init', '-q')
        (self.repo / 'node_modules').symlink_to(Path(__file__).resolve().parents[3] / 'node_modules', target_is_directory=True)
        self.name = 'scripts/ci/check.mjs'
        file = self.repo / self.name
        file.parent.mkdir(parents=True)
        self.content = b'export const value = 1;\nconst fixture = "import fake from \'../../src/utils/swagger\'";\n'
        file.write_bytes(self.content)
        self.git('add', '--', self.name)
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
        self.revision = self.git('rev-parse', 'HEAD').strip()
        self.expected = {self.name: hashlib.sha256(self.content).hexdigest()}

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.repo), *args], env=self.env, text=True)

    def test_pinned_blobs_ignore_worktree_changes_and_import_text_inside_strings(self):
        (self.repo / self.name).write_text('worktree drift')
        with patch.object(ci, 'SEEDS', (self.name,)):
            result = ci.stage_sources(self.repo, self.revision, self.base / 'selected', self.expected)
        self.assertEqual((self.base / 'selected' / self.name).read_bytes(), self.content)
        self.assertEqual(len(result['entries']), 1)
        self.assertEqual(result['revision'], self.revision)
        self.assertEqual((self.base / 'selected/docker-compose.yml').read_bytes(), b'')

    def test_manifest_digest_mismatch_refused_before_destination_write(self):
        with patch.object(ci, 'SEEDS', (self.name,)):
            with self.assertRaisesRegex(ValueError, 'differs from pinned artifact'):
                ci.stage_sources(self.repo, self.revision, self.base / 'selected', {self.name: '0' * 64})
        self.assertFalse((self.base / 'selected').exists())

    def test_credential_selection_refused_before_any_blob_read(self):
        original = ci.subprocess.check_output
        def guarded(args, **kwargs):
            if 'cat-file' in args:
                self.fail('credential selection must not read a blob')
            return original(args, **kwargs)
        with patch.object(ci, 'SEEDS', ('.env',)):
            with patch.object(ci.subprocess, 'check_output', guarded):
                with self.assertRaisesRegex(ValueError, 'refused before blob read'):
                    ci.stage_sources(self.repo, self.revision, self.base / 'selected', {})

    def test_short_revision_and_canonical_destination_refused(self):
        with self.assertRaisesRegex(ValueError, 'full pinned'):
            ci.stage_sources(self.repo, 'HEAD', self.base / 'selected')
        with self.assertRaisesRegex(ValueError, 'outside the canonical'):
            ci.stage_sources(self.repo, self.revision, self.repo / 'selected')

    def test_symlinked_source_blob_refused(self):
        (self.repo / self.name).unlink()
        (self.repo / self.name).symlink_to('/unreadable-private-target')
        self.git('add', '--', self.name)
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'link fixture')
        revision = self.git('rev-parse', 'HEAD').strip()
        with patch.object(ci, 'SEEDS', (self.name,)):
            with self.assertRaisesRegex(ValueError, 'only regular source'):
                ci.stage_sources(self.repo, revision, self.base / 'selected')


if __name__ == '__main__':
    unittest.main()
