import importlib.util
from pathlib import Path
import tempfile
import unittest


class OfflineProxyTest(unittest.TestCase):
    def test_excludes_unchecked_cache_admissions(self):
        spec = importlib.util.spec_from_file_location(
            'prepare', Path(__file__).parents[1] / 'prepare-offline-go.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as root:
            cache = Path(root) / 'cache'
            version = cache / 'example.test/mod/@v'
            version.mkdir(parents=True)
            for suffix in ('mod', 'info', 'zip', 'ziphash', 'lock'):
                (version / f'v1.0.0.{suffix}').write_text(suffix)
            (version / 'list').write_text('v1.0.0\n')
            out = Path(root) / 'out'
            module.prepare(cache, out)
            self.assertEqual(sorted(p.name for p in
                (out / 'modules/example.test/mod/@v').iterdir()),
                ['list', 'v1.0.0.info', 'v1.0.0.mod', 'v1.0.0.zip'])


if __name__ == '__main__':
    unittest.main()
