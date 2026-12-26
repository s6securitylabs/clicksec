import copy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import single_node_install as installer

IMAGE = 'sha256:' + 'a' * 64


def manifest():
    return {'profile': 'single-node', 'platform': 'linux/amd64',
            'release': {'version': '0.1.0-rc.1', 'revision': 'b' * 40},
            'services': {name: IMAGE for name in installer.SERVICES},
            'images': [{'id': IMAGE, 'references': [IMAGE]}]}


def compose(root):
    definitions = {name: {'image': IMAGE, 'platform': 'linux/amd64',
                         'pull_policy': 'never', 'networks': ['internal'],
                         'environment': {}, 'volumes': [], 'ports': []}
                   for name in installer.SERVICES}
    owners = {'ref_db_data': 'db', 'ref_ch_data': 'ch-server',
              'ref_db_config': 'db', 'ref_mongo_init_data': 'reference-mongo-init',
              'ref_mongo_init_config': 'reference-mongo-init',
              'ref_ch_logs': 'ch-server', 'ref_pipeline_keys': 'app',
              'ref_otel_gateway_queues': 'otel-collector',
              'ref_otel_gateway_supervisor': 'otel-collector',
              'ref_otel_edge_queues': 'otel-collector-edge',
              'ref_otel_edge_supervisor': 'otel-collector-edge'}
    for name, target in installer.VOLUME_TARGETS.items():
        definitions[owners[name]]['volumes'].append(
            {'type': 'volume', 'source': name, 'target': target})
    for target, source in installer.MOUNTS.items():
        owner = ('ch-server' if source.endswith('.xml') else
                 'otel-collector-edge' if source.endswith('.yaml') else
                 'reference-mongo-init')
        definitions[owner]['volumes'].append(
            {'type': 'bind', 'source': str(root / source), 'target': target,
             'read_only': True})
    return {'services': definitions, 'volumes': {name: {} for name in installer.VOLUMES},
            'networks': {'internal': {}}}


class EnrollmentRetryChecks:
    """Both standalone package installers must preserve staged identities."""

    def credentials(self):
        return {'teamApiKey': 'private-team-key-fixture',
                'gateway': {'instanceUid': '1' * 32, 'token': 'private-gateway-token-fixture'},
                'edge': {'instanceUid': '2' * 32, 'token': 'private-edge-token-fixture'}}

    def staged(self, target, enrolled=False, staged=True):
        state = {'project': 'clicksec-owned', 'enrolled': enrolled}
        definition = compose(Path('/bundle'))
        if staged:
            for role, service in (('gateway', 'otel-collector'), ('edge', 'otel-collector-edge')):
                definition['services'][service]['environment'].update(
                    OPAMP_AGENT_INSTANCE_ID=self.credentials()[role]['instanceUid'],
                    OPAMP_AGENT_AUTH='previous-private-token')
        self.installer.write_private(target / 'installation.json', state)
        self.installer.write_private(target / 'deployment.compose.json', definition)
        return state, definition

    def call_enroll(self, target, state, definition, credentials):
        return self.installer.enroll(Path('/bundle'), target, {}, 'c' * 64, credentials)

    def test_refuses_identity_replacement_before_any_file_or_docker_change(self):
        for enrolled in (False, True):
            for role in ('gateway', 'edge'):
                with self.subTest(enrolled=enrolled, role=role), tempfile.TemporaryDirectory() as temp:
                    target = Path(temp)
                    state, definition = self.staged(target, enrolled)
                    credentials = self.credentials()
                    credentials[role]['instanceUid'] = '3' * 32
                    original = {p.name: p.read_bytes() for p in target.iterdir()}
                    with patch.object(self.installer, 'existing_state', return_value=(state, definition)), patch.object(self.installer, 'run') as run:
                        with self.assertRaisesRegex(self.installer.EnrollmentError, 'original IDs'):
                            self.call_enroll(target, state, definition, credentials)
                    run.assert_not_called()
                    self.assertEqual(original, {p.name: p.read_bytes() for p in target.iterdir()})

    def test_duplicate_roles_and_malformed_payload_leave_private_state_unchanged(self):
        duplicate = self.credentials()
        duplicate['edge']['instanceUid'] = duplicate['gateway']['instanceUid']
        invalid = [None, [], 'private-input-fixture', {}, duplicate]
        for item in (None, [], 'private-role-fixture', {}, {'instanceUid': 123, 'token': 'private-token-fixture'}):
            credentials = self.credentials()
            credentials['edge'] = item
            invalid.append(credentials)
        for field in ('teamApiKey', 'token'):
            credentials = self.credentials()
            if field == 'teamApiKey':
                credentials[field] = 'private key with whitespace'
            else:
                credentials['edge'][field] = 'private token with whitespace'
            invalid.append(credentials)
        for payload in invalid:
            with self.subTest(payload_type=type(payload).__name__), tempfile.TemporaryDirectory() as temp:
                target = Path(temp)
                state, definition = self.staged(target, staged=False)
                original = {p.name: p.read_bytes() for p in target.iterdir()}
                with patch.object(self.installer, 'existing_state', return_value=(state, definition)), patch.object(self.installer, 'run') as run:
                    with self.assertRaises(self.installer.EnrollmentError) as raised:
                        self.call_enroll(target, state, definition, payload)
                self.assertNotIn('private', str(raised.exception))
                run.assert_not_called()
                self.assertEqual(original, {p.name: p.read_bytes() for p in target.iterdir()})

    def test_same_identity_retry_can_refresh_credentials_and_keeps_volumes(self):
        for enrolled in (False, True):
            with self.subTest(enrolled=enrolled), tempfile.TemporaryDirectory() as temp:
                target = Path(temp)
                state, definition = self.staged(target, enrolled)
                original = copy.deepcopy(definition)
                credentials = self.credentials()
                with patch.object(self.installer, 'existing_state', return_value=(state, definition)), patch.object(self.installer, 'run', return_value=b'') as run:
                    result = self.call_enroll(target, state, definition, credentials)
                updated = json.loads((target / 'deployment.compose.json').read_text())
                self.assertTrue(result['enrolled'])
                for role, service in (('gateway', 'otel-collector'), ('edge', 'otel-collector-edge')):
                    self.assertEqual(updated['services'][service]['volumes'], original['services'][service]['volumes'])
                    self.assertEqual(updated['services'][service]['environment']['OPAMP_AGENT_INSTANCE_ID'], credentials[role]['instanceUid'])
                    self.assertEqual(updated['services'][service]['environment']['OPAMP_AGENT_AUTH'], credentials[role]['token'])
                self.assertEqual(updated['volumes'], original['volumes'])
                self.assertEqual((target / 'deployment.compose.json').stat().st_mode & 0o777, 0o600)
                self.assertNotIn('private', json.dumps(result))
                self.assertNotIn('private', str(run.call_args))
                self.assertIn('--pull', run.call_args.args[0])
                self.assertNotIn('--volumes', run.call_args.args[0])

    def test_docker_failure_can_retry_staged_configuration_with_same_identity(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            state, definition = self.staged(target, staged=False)
            with patch.object(self.installer, 'existing_state', return_value=(state, definition)), patch.object(self.installer, 'run', side_effect=RuntimeError('fixture Docker unavailable')):
                with self.assertRaises(RuntimeError):
                    self.call_enroll(target, state, definition, self.credentials())
            # Enrollment state is local intent; a failed up is not an applied receipt.
            state = json.loads((target / 'installation.json').read_text())
            definition = json.loads((target / 'deployment.compose.json').read_text())
            with patch.object(self.installer, 'existing_state', return_value=(state, definition)), patch.object(self.installer, 'run', return_value=b'') as run:
                self.call_enroll(target, state, definition, self.credentials())
            run.assert_called_once()

    def test_enrolled_state_without_identity_fails_closed(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            state, definition = self.staged(target, enrolled=True, staged=False)
            original = {p.name: p.read_bytes() for p in target.iterdir()}
            with patch.object(self.installer, 'existing_state', return_value=(state, definition)), patch.object(self.installer, 'run') as run:
                with self.assertRaises(self.installer.EnrollmentError):
                    self.call_enroll(target, state, definition, self.credentials())
            run.assert_not_called()
            self.assertEqual(original, {p.name: p.read_bytes() for p in target.iterdir()})


class EnrollmentRetryTests(EnrollmentRetryChecks, unittest.TestCase):
    installer = installer


class InstallTests(unittest.TestCase):
    def fixture(self, root):
        for name in installer.FILES:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(name)
        (root / 'manifest.json').write_text(json.dumps(manifest()))
        for asset in installer.MOUNTS.values():
            (root / asset).chmod(0o644)
        return self.reseal(root)

    def reseal(self, root, omit=None):
        checksums = root / 'SHA256SUMS'
        checksums.write_text(''.join(
            installer.sha256(root / name) + '  ' + name + '\n'
            for name in sorted(installer.FILES) if name != omit))
        return installer.sha256(checksums)

    def test_verifies_external_pin_and_every_install_asset(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pin = self.fixture(root)
            self.assertEqual(installer.verify_bundle(root, pin), manifest())
            (root / 'assets/edge.config.yaml').write_text('changed')
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                installer.verify_bundle(root, pin)

    def test_refuses_bundle_supplied_or_wrong_pin(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            self.fixture(root)
            for pin in ('', 'a' * 64):
                with self.assertRaises(ValueError):
                    installer.verify_bundle(root, pin)

    def test_refuses_public_bind_assets_unreadable_by_container_users(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pin = self.fixture(root)
            for asset in installer.MOUNTS.values():
                with self.subTest(asset=asset):
                    path = root / asset
                    path.chmod(0o600)
                    with self.assertRaisesRegex(ValueError, 'mode 0644'):
                        installer.verify_bundle(root, pin)
                    path.chmod(0o644)
            self.assertEqual(installer.verify_bundle(root, pin), manifest())

    def test_refuses_extra_or_omitted_or_duplicate_or_symlink_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pin = self.fixture(root)
            (root / 'unexpected.txt').write_text('extra')
            with self.assertRaisesRegex(ValueError, 'file set'):
                installer.verify_bundle(root, pin)
            (root / 'unexpected.txt').unlink()
            pin = self.reseal(root, 'assets/config.xml')
            with self.assertRaisesRegex(ValueError, 'coverage'):
                installer.verify_bundle(root, pin)
            pin = self.reseal(root)
            checksums = root / 'SHA256SUMS'
            checksums.write_text(checksums.read_text() + checksums.read_text().splitlines()[0] + '\n')
            with self.assertRaisesRegex(ValueError, 'entry'):
                installer.verify_bundle(root, installer.sha256(checksums))
            self.reseal(root)
            (root / 'assets/config.xml').unlink()
            (root / 'assets/config.xml').symlink_to(root / 'LICENSE')
            with self.assertRaisesRegex(ValueError, 'symlinks'):
                installer.verify_bundle(root, installer.sha256(checksums))

    def test_refuses_mutable_tags_builds_socket_host_mount_or_external_network(self):
        root = Path('/artifact')
        definition = compose(root)
        installer.validate_compose(definition, manifest(), root)
        mutations = [
            lambda item: item['services']['app'].update(image='mutable:latest'),
            lambda item: item['services']['app'].update(build={'context': '/repos'}),
            lambda item: item['services']['app']['volumes'].append(
                {'type': 'bind', 'source': '/var/run/docker.sock', 'target': '/var/run/docker.sock'}),
            lambda item: item['services']['app']['volumes'].append(
                {'type': 'volume', 'source': 'ref_db_data', 'target': '/host'}),
            lambda item: item.update(networks={'internal': {'external': True}}),
            lambda item: item['services']['app']['ports'].append({'host_ip': '0.0.0.0'}),
        ]
        for mutate in mutations:
            with self.subTest(mutation=mutate):
                definition = compose(root)
                mutate(definition)
                with self.assertRaises(ValueError):
                    installer.validate_compose(definition, manifest(), root)

    def test_enrollment_secret_only_enters_private_file_and_not_commands_or_receipt(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'bundle'
            target = Path(temp) / 'installation'
            target.mkdir()
            definition = compose(root)
            state = {'project': 'clicksec-owned', 'ports': {}, 'bundle': str(root),
                     'checksumsSha256': 'c' * 64, 'installationId': 'd' * 32, 'enrolled': False}
            for service in definition['services'].values():
                service['labels'] = {'org.clicksec.installation': 'd' * 32}
            installer.write_private(target / 'installation.json', state)
            installer.write_private(target / 'deployment.compose.json', definition)
            secret = 'private-generated-fixture-secret'
            credentials = {'teamApiKey': secret,
                           'gateway': {'instanceUid': '1' * 32, 'token': secret},
                           'edge': {'instanceUid': '2' * 32, 'token': secret},
                           'webhookHostnameAllowlist': '172.20.0.1'}
            with patch.object(installer, 'run', return_value=b'') as run:
                result = installer.enroll(root, target, manifest(), 'c' * 64, credentials)
            self.assertNotIn(secret, json.dumps(result))
            self.assertNotIn(secret, str(run.call_args))
            self.assertEqual((target / 'deployment.compose.json').stat().st_mode & 0o777, 0o600)
            self.assertIn(secret, (target / 'deployment.compose.json').read_text())

    def test_down_retains_all_volumes(self):
        command = installer.compose_command(Path('/owned'), {'project': 'clicksec-owned'}, 'down')
        self.assertNotIn('--volumes', command)
        self.assertIn('/dev/null', command)
        environment = installer.clean_environment()
        self.assertEqual(environment['DOCKER_CONFIG'], '/nonexistent')
        self.assertEqual(set(environment), {'PATH', 'HOME', 'DOCKER_CONFIG'})


if __name__ == '__main__':
    unittest.main()
