"""Supported-profile completeness; no archive-link validation is exercised."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import recovery_docker
import recovery
import single_node_install as installer
from test_single_node_install import compose, manifest


class SupportedRecoveryTests(unittest.TestCase):
    def test_every_mongo_image_volume_has_an_explicit_owner(self):
        expected = {'ref_db_config': ('db', '/data/configdb'),
                    'ref_mongo_init_data': ('reference-mongo-init', '/data/db'),
                    'ref_mongo_init_config': ('reference-mongo-init', '/data/configdb')}
        for name, (owner, target) in expected.items():
            self.assertEqual(installer.VOLUME_TARGETS.get(name), target)
            self.assertEqual(installer.VOLUME_OWNERS.get(name), owner)

    def test_installer_rejects_state_moved_to_another_service_or_duplicate(self):
        root = Path('/artifact')
        for duplicate in (False, True):
            definition = compose(root)
            mount = copy.deepcopy(next(m for m in definition['services']['db']['volumes']
                                       if m['source'] == 'ref_db_data'))
            if not duplicate:
                definition['services']['db']['volumes'].remove(mount)
            definition['services']['app']['volumes'].append(mount)
            with self.assertRaises(ValueError):
                installer.validate_compose(definition, manifest(), root)

    def deployment(self, root):
        deployment = recovery_docker.Deployment.__new__(recovery_docker.Deployment)
        deployment.project = 'clicksec-recovery-fixture'
        deployment.files = [root / 'deployment.compose.json']
        deployment.files[0].write_text('{}')
        (root / 'installation.json').write_text('{}')
        deployment.compose = ['compose']
        deployment.ids = {}
        definition = compose(Path('/artifact'))
        definition['services']['app']['environment']['CLICKSEC_SUPPORTED_PROFILE'] = 'single-node'
        definition['volumes'] = {name: {'name': deployment.project + '_' + name}
                                 for name in installer.VOLUMES}
        containers = []
        for service, value in definition['services'].items():
            mounts = [{'Type': 'volume', 'Destination': m['target'], 'RW': True,
                       'Name': deployment.project + '_' + m['source']}
                      for m in value['volumes'] if m['type'] == 'volume']
            containers.append({'Id': service, 'Image': 'sha256:' + 'a' * 64,
                               'Config': {'Labels': {'com.docker.compose.service': service},
                                          'Env': [], 'Entrypoint': [], 'Cmd': []},
                               'Mounts': mounts, 'State': {'Running': service != 'reference-mongo-init'}})
        deployment.sorted_containers = lambda: (containers, [])
        deployment.docker = lambda arguments: json.dumps(definition).encode()
        return deployment, containers

    def test_supported_core_does_not_require_an_archive_product(self):
        with tempfile.TemporaryDirectory() as temporary:
            deployment, _ = self.deployment(Path(temporary))
            self.assertEqual(set(deployment.describe()['services']), installer.SERVICES)

    def test_supported_core_refuses_missing_or_anonymous_state(self):
        with tempfile.TemporaryDirectory() as temporary:
            deployment, containers = self.deployment(Path(temporary))
            containers[0]['Mounts'].append({'Type': 'volume', 'Destination': '/unexpected',
                                          'RW': True, 'Name': 'anonymous-fixture'})
            with self.assertRaises(ValueError):
                deployment.describe()

    def test_original_installer_identity_is_required_configuration(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            deployment, _ = self.deployment(root)
            (root / 'installation.json').unlink()
            with self.assertRaises(ValueError):
                deployment.configuration_files(deployment.describe())
            state = root / 'installation.json'
            state.write_text('{}')
            self.assertEqual(set(deployment.configuration_files(deployment.describe())),
                             {root / 'deployment.compose.json', state})

    def test_restore_preflight_requires_both_original_configuration_copies(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            deployment, _ = self.deployment(root)
            deployment.check_helper = lambda: None
            deployment.check_volume_users = lambda *_: None
            paths = list(deployment.configuration_files(deployment.describe()))
            backup = {'deployment': deployment.describe(), 'volumes': {},
                      'configuration_files': {str(p): 'configuration-' + str(i)
                                              for i, p in enumerate(paths)},
                      'files': {'configuration-' + str(i): installer.sha256(p)
                                for i, p in enumerate(paths)}}
            with patch('recovery.validate_backup', return_value=backup):
                recovery.restore(deployment, root, check=True)
                for path in paths:
                    partial = copy.deepcopy(backup)
                    del partial['configuration_files'][str(path)]
                    with patch('recovery.validate_backup', return_value=partial), \
                            self.assertRaisesRegex(ValueError, 'omits original'):
                        recovery.restore(deployment, root, check=True)
                altered = copy.deepcopy(backup)
                altered['files']['configuration-0'] = '0' * 64
                with patch('recovery.validate_backup', return_value=altered), \
                        self.assertRaisesRegex(ValueError, 'differs from original'):
                    recovery.restore(deployment, root, check=True)


if __name__ == '__main__':
    unittest.main()
