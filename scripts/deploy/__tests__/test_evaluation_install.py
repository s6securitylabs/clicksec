"""Private evaluation package admission; no service or credential operations."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).parents[1]))
import evaluation_install as installer
from test_single_node_install import (EnrollmentRetryChecks, compose as core_compose,
                                      manifest as core_manifest)


def manifest():
    value = core_manifest()
    value['profile'] = 'single-node-collection'
    value['release']['version'] = '0.2.0-dev.3'
    value['services']['clicksec-preview-runner'] = value['services']['app']
    return value


def compose(root):
    value = core_compose(root)
    ch_env = value['services']['ch-server']['environment']
    ch_env.pop('CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT', None)
    ch_env['CLICKHOUSE_SKIP_USER_SETUP'] = '1'
    value['networks']['preview'] = {'internal': True}
    for service in value['services'].values():
        for mount in service.get('volumes', []):
            asset = installer.MOUNTS.get(mount.get('target'))
            if asset:
                mount['source'] = asset
    app = value['services']['app']
    app['networks'] = ['internal', 'preview']
    app['environment'].update(CLICKSEC_SUPPORTED_PROFILE='single-node', CLICKSEC_EVALUATION_PREVIEW='true', CLICKSEC_COLLECTION_ENABLED='true')
    auth = {'type': 'bind', 'source': '@installation/preview-runner-auth',
            'target': '/run/secrets/clicksec_preview_runner_auth', 'read_only': True}
    app['volumes'].append(auth)
    value['services']['clicksec-preview-runner'] = {
        'image': app['image'], 'platform': 'linux/amd64', 'pull_policy': 'never',
        'networks': ['preview'], 'volumes': [copy.deepcopy(auth)], 'ports': [],
        **installer.runner_restrictions()}
    return value


class EvaluationEnrollmentRetryTests(EnrollmentRetryChecks, unittest.TestCase):
    installer = installer


class EvaluationTests(unittest.TestCase):
    def test_case_findings_require_their_explicit_v03_package_scope(self):
        root = Path('/bundle')
        value = compose(root)
        value['services']['app']['environment'].update(
            CLICKSEC_FLEET_CONFIG_ENABLED='true',
            CLICKSEC_DETECTION_HISTORY_ENABLED='true',
            CLICKSEC_CASE_FINDINGS_ENABLED='true')
        scoped = manifest()
        scoped.update(profile='single-node-case-v03')
        scoped['release']['version'] = '0.3.0-dev.4'
        installer.validate_compose(value, scoped, root)
        for profile, version in installer.RELEASE_SCOPES.items():
            if profile == 'single-node-case-v03':
                continue
            other = copy.deepcopy(scoped)
            other.update(profile=profile)
            other['release']['version'] = version
            with self.assertRaises(ValueError):
                installer.validate_compose(value, other, root)
        for flag in ['CLICKSEC_CASE_FINDINGS_ENABLED', 'CLICKSEC_DETECTION_HISTORY_ENABLED']:
            incomplete = copy.deepcopy(value)
            incomplete['services']['app']['environment'].pop(flag)
            with self.assertRaises(ValueError):
                installer.validate_compose(incomplete, scoped, root)

    def test_detection_history_requires_its_explicit_v03_package_scope(self):
        root = Path('/bundle')
        value = compose(root)
        value['services']['app']['environment'].update(
            CLICKSEC_FLEET_CONFIG_ENABLED='true',
            CLICKSEC_DETECTION_HISTORY_ENABLED='true')
        scoped = manifest()
        scoped.update(profile='single-node-detection-v03')
        scoped['release']['version'] = '0.3.0-dev.2'
        installer.validate_compose(value, scoped, root)
        for profile, version in [('single-node-collection', '0.2.0-dev.3'),
                                 ('single-node-fleet-v03', '0.3.0-dev.1')]:
            other = copy.deepcopy(scoped)
            other.update(profile=profile)
            other['release']['version'] = version
            with self.assertRaises(ValueError):
                installer.validate_compose(value, other, root)
        value['services']['app']['environment'].pop('CLICKSEC_DETECTION_HISTORY_ENABLED')
        with self.assertRaises(ValueError):
            installer.validate_compose(value, scoped, root)

    def test_fleet_capability_belongs_only_to_the_explicit_v03_release(self):
        root = Path('/bundle')
        value = compose(root)
        value['services']['app']['environment']['CLICKSEC_FLEET_CONFIG_ENABLED'] = 'true'
        with self.assertRaises(ValueError):
            installer.validate_compose(value, manifest(), root)
        v03 = manifest()
        v03['profile'] = 'single-node-fleet-v03'
        v03['release']['version'] = '0.3.0-dev.1'
        installer.validate_compose(value, v03, root)
        value['services']['app']['environment'].pop('CLICKSEC_FLEET_CONFIG_ENABLED')
        with self.assertRaises(ValueError):
            installer.validate_compose(value, v03, root)

    def test_publishes_the_managed_edge_input_that_runs_saved_processing(self):
        self.assertEqual(installer.PORTS['edge'], ('otel-collector-edge', 4318))

    def test_admits_exact_restricted_runner_with_core_profile(self):
        installer.validate_compose(compose(Path('/bundle')), manifest(), Path('/bundle'))

    def test_refuses_clickhouse_entrypoint_overriding_restricted_users(self):
        for change in [lambda env: env.pop('CLICKHOUSE_SKIP_USER_SETUP'),
                       lambda env: env.update(CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT='1')]:
            with self.subTest(change=change):
                value = compose(Path('/bundle'))
                change(value['services']['ch-server']['environment'])
                with self.assertRaises(ValueError):
                    installer.validate_compose(value, manifest(), Path('/bundle'))

    def test_portable_template_assets_become_confined_installed_mounts(self):
        root = Path('/bundle')
        value = compose(root)
        for service in value['services'].values():
            for mount in service.get('volumes', []):
                asset = installer.MOUNTS.get(mount.get('target'))
                if asset:
                    mount['source'] = asset
        installer.validate_compose(value, manifest(), root)
        installed = copy.deepcopy(value)
        target = Path('/new-installation')
        for service in installed['services'].values():
            for mount in service.get('volumes', []):
                if mount.get('target') == '/run/secrets/clicksec_preview_runner_auth':
                    mount['source'] = str(target / 'preview-runner-auth')
                elif mount.get('target') in installer.MOUNTS:
                    mount['source'] = str(root / mount['source'])
        installer.validate_compose(installed, manifest(), root, target)
        # Relative paths belong only to the portable template, never installed state.
        with self.assertRaises(ValueError):
            installer.validate_compose(value, manifest(), root, target)

    def test_refuses_runner_egress_host_access_or_changed_execution(self):
        changes = [lambda d: d['services']['clicksec-preview-runner'].update(networks=['internal']),
                   lambda d: d['services']['clicksec-preview-runner'].update(read_only=False),
                   lambda d: d['services']['clicksec-preview-runner'].update(entrypoint=['sh']),
                   lambda d: d['services']['clicksec-preview-runner'].update(ports=[{'host_ip': '127.0.0.1'}]),
                   lambda d: d['services']['app']['environment'].pop('CLICKSEC_SUPPORTED_PROFILE'),
                   lambda d: d['services']['app']['volumes'][-1].update(source='/some/other/credential'),
                   lambda d: d['services']['clicksec-preview-runner']['volumes'][0].update(read_only=False)]
        for change in changes:
            with self.subTest(change=change):
                value = compose(Path('/bundle'))
                change(value)
                with self.assertRaises(ValueError):
                    installer.validate_compose(value, manifest(), Path('/bundle'))

    def test_requires_external_pin_and_complete_member_coverage(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in installer.FILES:
                p = root / name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(name)
            (root / 'manifest.json').write_text(json.dumps(manifest()))
            for asset in installer.MOUNTS.values():
                (root / asset).chmod(0o644)
            (root / 'SHA256SUMS').write_text(''.join(installer.sha256(root / name) + '  ' + name + '\n' for name in sorted(installer.FILES)))
            pin = installer.sha256(root / 'SHA256SUMS')
            self.assertEqual(installer.verify_bundle(root, pin), manifest())
            with self.assertRaises(ValueError):
                installer.verify_bundle(root, '0' * 64)
            (root / 'PIPELINES.md').write_text('tampered')
            with self.assertRaises(ValueError):
                installer.verify_bundle(root, pin)

    def test_verifies_the_explicit_v03_fleet_package_without_accepting_a_mislabeled_v02(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in installer.FILES:
                p = root / name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(name)
            for asset in installer.MOUNTS.values():
                (root / asset).chmod(0o644)
            value = manifest()
            value['profile'] = 'single-node-fleet-v03'
            value['release']['version'] = '0.3.0-dev.1'
            def seal():
                (root / 'manifest.json').write_text(json.dumps(value))
                (root / 'SHA256SUMS').write_text(''.join(installer.sha256(root / name) + '  ' + name + '\n' for name in sorted(installer.FILES)))
                return installer.sha256(root / 'SHA256SUMS')
            self.assertEqual(installer.verify_bundle(root, seal()), value)
            value['release']['version'] = '0.2.0-dev.3'
            with self.assertRaises(ValueError):
                installer.verify_bundle(root, seal())


if __name__ == '__main__':
    unittest.main()
