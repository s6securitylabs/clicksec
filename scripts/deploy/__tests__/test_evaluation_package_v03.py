"""Admission for one immutable dev.5 package; no Docker or network operations."""
import copy
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import evaluation_bundle as bundle
import evaluation_install as installer
from test_evaluation_install import compose, manifest


def dev5():
    record = manifest()
    record['profile'] = 'single-node-case-v03'
    record['release']['version'] = '0.3.0-dev.5'
    config = compose(Path('/bundle'))
    config['services']['app']['environment'].update(
        CLICKSEC_FLEET_CONFIG_ENABLED='true',
        CLICKSEC_DETECTION_HISTORY_ENABLED='true',
        CLICKSEC_CASE_FINDINGS_ENABLED='true')
    for name, service in config['services'].items():
        memory = (256 if name == 'clicksec-preview-runner' else 896) * 1024**2
        service.update(init=True, cpus=0.4, mem_limit=memory,
                       memswap_limit=memory, pids_limit=64 if name == 'clicksec-preview-runner' else 512,
                       restart='no')
    return record, config


class Dev5Tests(unittest.TestCase):
    def test_dev5_keeps_case_profile_and_enforces_the_complete_budget(self):
        record, config = dev5()
        installer.validate_compose(config, record, Path('/bundle'))
        for field, value in [('cpus', 4), ('mem_limit', 8 * 1024**3),
                             ('memswap_limit', -1), ('pids_limit', 0),
                             ('init', False), ('restart', 'always')]:
            bad = copy.deepcopy(config)
            bad['services']['app'][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                installer.validate_compose(bad, record, Path('/bundle'))
        for profile, version in [('single-node-collection', '0.3.0-dev.5'),
                                 ('single-node-case-v03', '0.3.0-dev.6')]:
            bad = copy.deepcopy(record)
            bad['profile'], bad['release']['version'] = profile, version
            with self.assertRaises(ValueError):
                installer.validate_compose(config, bad, Path('/bundle'))

    def test_dev5_complete_bundle_requires_the_independent_pin(self):
        record, _ = dev5()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in installer.FILES:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(name)
            (root / 'manifest.json').write_text(json.dumps(record))
            for name in installer.MOUNTS.values():
                (root / name).chmod(0o644)
            (root / 'SHA256SUMS').write_text(''.join(
                installer.sha256(root / name) + '  ' + name + '\n'
                for name in sorted(installer.FILES)))
            pin = installer.sha256(root / 'SHA256SUMS')
            self.assertEqual(installer.verify_bundle(root, pin), record)
            with self.assertRaises(ValueError):
                installer.verify_bundle(root, '0' * 64)
            (root / 'single_node_install.py').write_text('changed executable')
            with self.assertRaises(ValueError):
                installer.verify_bundle(root, pin)

    def test_reused_application_keeps_its_actual_revision_and_version(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            compiled = root / 'compiled.json'
            compiled.write_text('{"compiled":true}')
            identity = {'revision': 'a' * 40, 'imageId': 'sha256:' + 'b' * 64,
                        'version': '0.3.0-accepted-eval', 'platform': 'linux/amd64',
                        'compiledManifestSHA256': bundle.digest(compiled),
                        'runtimeManifestSHA256': 'c' * 64}
            path = root / 'identity.json'
            path.write_text(json.dumps(identity))
            pin = bundle.digest(path)
            details = {'Id': identity['imageId'], 'Os': 'linux', 'Architecture': 'amd64',
                       'Config': {'Labels': {
                           'org.opencontainers.image.source': 'https://source.example.test/clicksec.git',
                           'org.opencontainers.image.revision': identity['revision'],
                           'org.opencontainers.image.version': identity['version'],
                           'io.clicksec.build.compiled-manifest': identity['compiledManifestSHA256'],
                           'io.clicksec.build.runtime-manifest': identity['runtimeManifestSHA256']}}}
            with (patch.object(bundle, 'run', return_value=b''),
                  patch.dict(os.environ, CLICKSEC_SOURCE_URL='https://source.example.test/clicksec.git')):
                observed = bundle.verify_reused_application(root, path, pin, identity['imageId'], compiled, details)
                self.assertEqual(observed, identity)
                for key in ['org.opencontainers.image.revision', 'org.opencontainers.image.version',
                            'io.clicksec.build.compiled-manifest', 'io.clicksec.build.runtime-manifest']:
                    wrong = copy.deepcopy(details)
                    wrong['Config']['Labels'][key] = 'unbound'
                    with self.subTest(key=key), self.assertRaises(ValueError):
                        bundle.verify_reused_application(root, path, pin, identity['imageId'], compiled, wrong)
                with self.assertRaises(ValueError):
                    bundle.verify_reused_application(root, path, '0' * 64, identity['imageId'], compiled, details)
                for address, message in [('https://elsewhere.example.test/clicksec.git', 'differs from its accepted'),
                                         ('', 'CLICKSEC_SOURCE_URL is not set')]:
                    with (self.subTest(address=address), patch.dict(os.environ, CLICKSEC_SOURCE_URL=address),
                          self.assertRaisesRegex(ValueError, message)):
                        bundle.verify_reused_application(root, path, pin, identity['imageId'], compiled, details)
            with (patch.object(bundle, 'run', return_value=b'packages/api/src/changed.ts\n'),
                  patch.dict(os.environ, CLICKSEC_SOURCE_URL='https://source.example.test/clicksec.git')):
                with self.assertRaises(ValueError):
                    bundle.verify_reused_application(root, path, pin, identity['imageId'], compiled, details)


if __name__ == '__main__':
    unittest.main()
