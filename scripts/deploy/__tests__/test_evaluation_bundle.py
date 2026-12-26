"""Commit correspondence checks; no image, network or archive execution."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).parents[1]))
from evaluation_bundle import verify_committed_inputs


class SourceBindingTests(unittest.TestCase):
    def test_material_input_must_exist_in_head_and_match_its_blob(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            subprocess.run(['git', 'init', '-q', str(root)], check=True)
            (root / 'tracked.py').write_text('pass\n')
            subprocess.run(['git', '-C', str(root), 'add', 'tracked.py'], check=True)
            subprocess.run(['git', '-C', str(root), '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'], check=True)
            (root / 'untracked.py').write_text('pass\n')
            with self.assertRaises(ValueError):
                verify_committed_inputs(root, ['untracked.py'])
            verify_committed_inputs(root, ['tracked.py'])
            (root / 'tracked.py').write_text('print(1)\n')
            with self.assertRaises(ValueError):
                verify_committed_inputs(root, ['tracked.py'])


if __name__ == '__main__':
    unittest.main()
