import contextlib
import io
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import make_settings  # noqa: E402

SECRETS = ['EXPRESS_SESSION_SECRET', 'CLICKSEC_CLICKHOUSE_PASSWORD',
           'CLICKSEC_LAKE_CLICKHOUSE_PASSWORD', 'RUSTFS_ACCESS_KEY',
           'RUSTFS_SECRET_KEY', 'LAKEKEEPER_PG_PASSWORD', 'LAKEKEEPER_PG_ENCRYPTION_KEY']
OLD = {'RUSTFS_ACCESS_KEY': 'clicksec-dev-access', 'RUSTFS_SECRET_KEY': 'clicksec-dev-secret-placeholder'}


class Base(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.volumes, self.containers, self.opens, self.catalog = set(), {}, True, True
        for name, value in {'volumes': lambda _: self.volumes, 'containers': lambda _: self.containers,
                            'storage_opens': lambda _: self.opens,
                            'catalog_opens': lambda *_: self.catalog}.items():
            patcher = patch.object(make_settings, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_it(self, *arguments):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            make_settings.main([str(item) for item in arguments])
        return output.getvalue()


class NewInstallation(Base):
    def test_makes_private_settings_and_shows_no_value(self):
        output = self.run_it(self.root / 'one')
        path = self.root / 'one' / make_settings.SETTINGS
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
        values = make_settings.read_settings(path)
        for name in SECRETS:
            self.assertRegex(values[name], r'\A[0-9a-f]{32,64}\Z', name)
            self.assertNotIn(values[name], output)

    def test_two_installations_share_no_secret(self):
        found = []
        for name in ('one', 'two'):
            self.run_it(self.root / name)
            values = make_settings.read_settings(self.root / name / make_settings.SETTINGS)
            found += [values[item] for item in SECRETS]
        self.assertEqual(len(set(found)), 2 * len(SECRETS))

    def test_never_replaces_settings(self):
        self.run_it(self.root / 'one')
        path = self.root / 'one' / make_settings.SETTINGS
        before = path.read_bytes()
        with self.assertRaisesRegex(make_settings.Stop, 'exists already'):
            self.run_it(self.root / 'one')
        self.assertEqual(path.read_bytes(), before)

    def test_does_not_follow_a_link(self):
        (self.root / 'one').mkdir()
        (self.root / 'one' / make_settings.SETTINGS).symlink_to(self.root / 'elsewhere')
        with self.assertRaises(make_settings.Stop):
            self.run_it(self.root / 'one')
        self.assertFalse((self.root / 'elsewhere').exists())

    def test_refuses_when_there_is_data_already(self):
        self.volumes = {'ref_db_data'}
        with self.assertRaisesRegex(make_settings.Stop, 'already a ClickSec with data'):
            self.run_it(self.root / 'one')
        self.assertFalse((self.root / 'one').exists())


class ExistingInstallation(Base):
    def setUp(self):
        super().setUp()
        self.path = self.root / '.env'
        self.path.write_text('HYPERDX_API_PORT=8000\nEXPRESS_SESSION_SECRET=its-own')
        self.volumes = {'ref_db_data', 'ref_rustfs_data'}
        self.containers = {'rustfs': {'id': 'r', 'running': True, 'environment': dict(OLD)}}

    def test_first_only_says_what_it_would_do(self):
        before = self.path.read_bytes()
        output = self.run_it('--existing', self.path)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertIn('Nothing was changed', output)
        self.assertIn('They were tried and open the storage', output)
        self.assertIn('WARNING: everyone can read the value of RUSTFS_ACCESS_KEY, RUSTFS_SECRET_KEY', output)
        for value in OLD.values():
            self.assertNotIn(value, output)

    def test_keeps_the_keys_in_use(self):
        self.containers['rustfs']['environment'] = {'RUSTFS_ACCESS_KEY': 'mine', 'RUSTFS_SECRET_KEY': 'x$y z'}
        output = self.run_it('--existing', self.path, '--write')
        text = self.path.read_text()
        self.assertTrue(text.startswith('HYPERDX_API_PORT=8000\nEXPRESS_SESSION_SECRET=its-own\n'))
        self.assertIn("RUSTFS_ACCESS_KEY=mine\nRUSTFS_SECRET_KEY='x$y z'\n", text)
        self.assertNotIn('x$y z', output)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        self.assertIn('Nothing has to be added', self.run_it('--existing', self.path, '--write'))

    def test_uses_the_old_public_keys_when_no_container_is_left(self):
        self.containers = {}
        self.run_it('--existing', self.path, '--write')
        self.assertLessEqual(OLD.items(), make_settings.read_settings(self.path).items())

    def test_stops_when_the_storage_refuses_its_keys(self):
        self.opens = False
        before = self.path.read_bytes()
        with self.assertRaisesRegex(make_settings.Stop, 'refuses the keys'):
            self.run_it('--existing', self.path, '--write')
        self.assertEqual(self.path.read_bytes(), before)

    def test_stops_when_settings_and_container_differ(self):
        self.path.write_text('RUSTFS_ACCESS_KEY=another\n')
        with self.assertRaisesRegex(make_settings.Stop, 'another value'):
            self.run_it('--existing', self.path, '--write')

    def test_leaves_an_installation_without_a_lake_alone(self):
        output = self.run_it('--existing', self.path, '--write')
        self.assertIn('no lake catalog', output)
        self.assertNotIn('LAKEKEEPER', self.path.read_text())

    def test_never_makes_up_an_encryption_key(self):
        self.volumes.add('ref_pg_data')
        before = self.path.read_bytes()
        with self.assertRaisesRegex(make_settings.Stop, 'LAKEKEEPER_PG_PASSWORD is missing'):
            self.run_it('--existing', self.path, '--write')
        self.containers['postgres'] = {'id': 'p', 'running': True, 'environment': {'POSTGRES_PASSWORD': 'pg'}}
        with self.assertRaisesRegex(make_settings.Stop, 'LAKEKEEPER_PG_ENCRYPTION_KEY is missing'):
            self.run_it('--existing', self.path, '--write')
        self.assertEqual(self.path.read_bytes(), before)
        self.containers['lakekeeper'] = {'id': 'l', 'running': True,
                                         'environment': {'LAKEKEEPER__PG_ENCRYPTION_KEY': 'the-key'}}
        self.run_it('--existing', self.path, '--write')
        self.assertIn('LAKEKEEPER_PG_ENCRYPTION_KEY=the-key\n', self.path.read_text())

    def test_makes_a_password_for_the_lake_user_only_when_it_is_used(self):
        output = self.run_it('--existing', self.path, '--write')
        self.assertIn('CLICKSEC_LAKE_CLICKHOUSE_PASSWORD: not needed', output)
        self.assertNotIn('CLICKSEC_LAKE_CLICKHOUSE_PASSWORD', self.path.read_text())
        for switch in make_settings.LAKE_SWITCHES:
            path = self.root / switch
            path.write_text(switch + '=true\n')
            output = self.run_it('--existing', path, '--write')
            value = make_settings.read_settings(path)['CLICKSEC_LAKE_CLICKHOUSE_PASSWORD']
            self.assertRegex(value, r'\A[0-9a-f]{64}\Z')
            self.assertNotIn(value, output)
            self.assertIn('Nothing has to be added', self.run_it('--existing', path, '--write'))

    def test_finds_the_lake_switch_in_the_running_app(self):
        self.containers['app'] = {'id': 'a', 'running': True,
                                  'environment': {'CLICKSEC_LAKE_READER_ENABLED': 'true'}}
        self.assertIn('It gets a new random value', self.run_it('--existing', self.path))

    def test_names_a_password_that_clickhouse_cannot_start_with(self):
        for value in ('one&two', 'one<two'):
            self.path.write_text("CLICKSEC_CLICKHOUSE_PASSWORD='" + value + "'\n")
            output = self.run_it('--existing', self.path)
            self.assertIn('WARNING: CLICKSEC_CLICKHOUSE_PASSWORD has the character & or <', output)
            self.assertNotIn(value, output)
        # Also when it was set in another way, so far without these settings.
        self.path.write_text('')
        self.containers['ch-server'] = {'id': 'c', 'running': True,
                                        'environment': {'CLICKHOUSE_PASSWORD': 'one&two'}}
        self.assertIn('has the character & or <', self.run_it('--existing', self.path))
        self.path.write_text("CLICKSEC_CLICKHOUSE_PASSWORD='fine>this'\n")
        self.assertNotIn('has the character', self.run_it('--existing', self.path))

    def test_stops_for_a_wrong_project_name(self):
        self.volumes, self.containers = set(), {}
        with self.assertRaisesRegex(make_settings.Stop, 'no ClickSec with the name other'):
            self.run_it('--existing', self.path, '--project', 'other')


if __name__ == '__main__':
    unittest.main()
