"""The shipped installer has one lifecycle owner, including failed init."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('lifecycle', ROOT / 'scripts/test-environment.py')
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)


class InstallerLifecycleTests(unittest.TestCase):
    def exercise(self, result, installed):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bundle, target = root / 'bundle', root / 'installation'
            bundle.mkdir()
            (bundle / 'compose.json').write_text('{}')
            run = lifecycle.Run(60, root / 'receipts')
            calls, helpers = [], []
            def call(args, **kwargs):
                calls.append(args)
                if args[:2] == ['docker', 'create']:
                    return 'owned-admission'
                if args[0] == 'systemd-run':
                    helper = Path(args[-1]).read_text()
                    helpers.append(helper)
                    self.assertIn("'init'", helper)
                    self.assertIn(str(bundle / 'single_node_install.py'), helper)
                    self.assertIn(run.project, helper)
                    self.assertIn("['true']", helper)
                    if installed:
                        target.mkdir()
                        (target / 'deployment.compose.json').write_text('{}')
                    if isinstance(result, Exception):
                        raise result
                    return result
                if 'show' in args:
                    return 'inactive'
                return '' if kwargs.get('capture') else 0
            run.call = call
            with patch.object(lifecycle, 'installer_inputs', return_value={'services': {'app': {'image': 'fixture:local'}}}):
                code = run.execute_installer(bundle, 'a' * 64, target, ['true'])
            self.assertEqual(code, result.code if isinstance(result, lifecycle.Stopped) else result)
            self.assertEqual(len(helpers), 1)
            self.assertFalse(any('up' in command for command in calls), 'runner must not pre-start the installation')
            down = next(command for command in calls if 'down' in command)
            expected = target / 'deployment.compose.json' if installed else bundle / 'compose.json'
            self.assertIn(str(expected), down)
            self.assertLess(next(i for i, a in enumerate(calls) if 'logs' in a), calls.index(down))
            self.assertEqual([a for a in calls if a[:2] == ['docker', 'rm']], [['docker', 'rm', '-v', 'owned-admission']])
            receipt = json.loads((run.evidence / 'result.json').read_text())
            self.assertEqual(receipt['cleanupErrors'], [])

    def test_normal_shipped_init_then_payload_and_owned_cleanup(self):
        self.exercise(0, True)

    def test_init_failure_before_configuration_still_releases_owned_admission(self):
        self.exercise(23, False)

    def test_interruption_after_configuration_cleans_the_same_project(self):
        self.exercise(lifecycle.Stopped(143), True)

    def test_invalid_package_and_existing_target_never_acquire_admission(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for existing in (False, True):
                target = root / str(existing)
                if existing:
                    target.mkdir()
                run = lifecycle.Run(30, root / 'receipts')
                calls = []
                run.call = lambda args, **kwargs: calls.append(args)
                with patch.object(lifecycle, 'installer_inputs', side_effect=ValueError('untrusted package')):
                    self.assertEqual(run.execute_installer(root, '0' * 64, target, ['true']), 1)
                self.assertEqual(calls, [])


if __name__ == '__main__':
    unittest.main()
