"""The payload must not inherit the owner's user-manager connection."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('lifecycle', ROOT / 'scripts/test-environment.py')
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)


class BrowserContainment(unittest.TestCase):
    def test_payload_cannot_use_the_owner_session_or_default_manager_socket(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = lifecycle.Run(30, root / 'evidence')
            run.env.update(XDG_RUNTIME_DIR='/run/user/1000',
                           DBUS_SESSION_BUS_ADDRESS='unix:path=/run/user/1000/bus',
                           DBUS_STARTER_ADDRESS='unix:path=/run/user/1000/bus')
            owner_env = dict(run.env)
            calls = []

            def call(args, **kwargs):
                calls.append(args)
                # systemd-run itself must still reach the owner's manager.
                self.assertEqual(kwargs['env']['XDG_RUNTIME_DIR'], owner_env['XDG_RUNTIME_DIR'])
                self.assertEqual(kwargs['env']['DBUS_SESSION_BUS_ADDRESS'], owner_env['DBUS_SESSION_BUS_ADDRESS'])
                effective = {}
                for argument in args:
                    if argument.startswith('--setenv='):
                        key, separator, value = argument[len('--setenv='):].partition('=')
                        effective[key] = value if separator else kwargs['env'][key]
                runtime = Path(effective['XDG_RUNTIME_DIR'])
                self.assertNotEqual(str(runtime), owner_env['XDG_RUNTIME_DIR'])
                self.assertEqual(runtime.parent, root)
                self.assertEqual(runtime.stat().st_mode & 0o777, 0o700)
                self.assertFalse((runtime / 'bus').exists())
                self.assertFalse((runtime / 'systemd/private').exists())
                self.assertEqual(effective['DBUS_SESSION_BUS_ADDRESS'], 'unix:path=' + str(runtime / 'bus'))
                self.assertEqual(effective['DBUS_STARTER_ADDRESS'], effective['DBUS_SESSION_BUS_ADDRESS'])
                self.assertEqual(effective['CLICKSEC_TEST_PROJECT'], run.project)
                return 23

            run.call = call
            try:
                with patch.object(lifecycle.shutil, 'which', return_value='/usr/bin/docker'):
                    self.assertEqual(run.payload(['false'], root, root / 'compose.json', {
                        'DBUS_SESSION_BUS_ADDRESS': owner_env['DBUS_SESSION_BUS_ADDRESS'],
                        'XDG_RUNTIME_DIR': owner_env['XDG_RUNTIME_DIR'],
                    }), 23)
                self.assertEqual(len(calls), 1)
                self.assertEqual(run.env, owner_env)
            finally:
                run.log.close()


if __name__ == '__main__':
    unittest.main()
