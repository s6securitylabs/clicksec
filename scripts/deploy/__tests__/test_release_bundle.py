import hashlib
import json
import os
import sys
import tarfile
from contextlib import redirect_stdout
from io import BytesIO, StringIO
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))

from release_bundle import (  # noqa: E402
    _inspect_release_images,
    build_inventory,
    build_release_environment,
    is_canonical_digest_reference,
    load_bundle,
    validate_bundle,
)


REVISION = 'a' * 40
VERSION = '0.1.0-rc.1'
SOURCE = 'https://source.example.test/clicksec.git'


def setUpModule():
    setting = patch.dict(os.environ, CLICKSEC_SOURCE_URL=SOURCE)
    setting.start()
    unittest.addModuleCleanup(setting.stop)


def image(image_id, *, labeled=True, revision=REVISION):
    labels = {}
    if labeled:
        labels = {
            'org.opencontainers.image.source': SOURCE,
            'org.opencontainers.image.revision': revision,
            'org.opencontainers.image.version': VERSION,
        }
    return {
        'Id': image_id,
        'RepoDigests': ['example.invalid/image@' + image_id],
        'Config': {'Labels': labels},
    }


class ReleaseBundleTests(unittest.TestCase):
    def test_single_node_inventory_requires_exact_services_and_linux_amd64(self):
        from release_bundle import SINGLE_NODE_SERVICES
        image_id = 'sha256:' + '7' * 64
        details = image(image_id)
        details.update(Os='linux', Architecture='amd64')
        services = {service: image_id for service in SINGLE_NODE_SERVICES}
        inventory = build_inventory({image_id: details}, VERSION, REVISION,
                                    services=services, profile='single-node')
        self.assertEqual(inventory['platform'], 'linux/amd64')
        self.assertEqual(inventory['images'][0]['platform'],
                         {'os': 'linux', 'architecture': 'amd64'})
        self.assertEqual(inventory['images'][0]['loadReferences'],
                         ['clicksec-offline/image:sha256-' + '7' * 64])
        details['RepoDigests'] = []
        with self.assertRaisesRegex(ValueError, 'manifest digests'):
            build_inventory({image_id: details}, VERSION, REVISION,
                            services=services, profile='single-node')
        details['RepoDigests'] = ['example.invalid/image@' + image_id]
        with self.assertRaisesRegex(ValueError, 'must be exact'):
            build_inventory({image_id: details}, VERSION, REVISION,
                            services={**services, 'rustfs': image_id}, profile='single-node')
        details['Architecture'] = 'arm64'
        with self.assertRaisesRegex(ValueError, 'linux/amd64'):
            build_inventory({image_id: details}, VERSION, REVISION,
                            services=services, profile='single-node')

    def test_image_dependency_inventory_reads_only_allowed_metadata_and_removes_container(self):
        from release_bundle import inspect_image_dependencies
        data = BytesIO()
        with tarfile.open(fileobj=data, mode='w') as archive:
            for name, content in {
                'lib/apk/db/installed': b'P:example\nV:1.2.3\nA:x86_64\nL:MIT\n\n',
                'app/node_modules/example/package.json': b'{"name":"example","version":"1.2.3","license":"MIT"}',
                'app/node_modules/example/LICENSE': b'Example MIT license text',
                'etc/shadow': b'excluded-credential-content',
                'app/.env/LICENSE': b'excluded-credential-content',
                'app/node_modules/example/other.txt': b'excluded-other-content',
            }.items():
                item = tarfile.TarInfo(name)
                item.size = len(content)
                archive.addfile(item, BytesIO(content))
        data.seek(0)
        container = '8' * 64
        class Process:
            stdout = data
            def wait(self):
                return 0
            def poll(self):
                return 0
        with tempfile.TemporaryDirectory() as directory:
            with patch('release_bundle._docker', side_effect=[container.encode(), b'', b'', b'']) as docker:
                with patch('release_bundle.subprocess.Popen', return_value=Process()):
                    result = inspect_image_dependencies('sha256:' + '7' * 64, Path(directory))
        self.assertEqual(result['nodePackages'][0]['name'], 'example')
        self.assertEqual(result['osPackages'][0]['packages'][0]['license'], 'MIT')
        self.assertEqual(len(result['licenseTexts']), 1)
        self.assertNotIn('excluded-', json.dumps(result))
        self.assertIn(['rm', '-v', container], [call.args[0] for call in docker.call_args_list])

    def test_go_binary_inventory_streams_chunks_to_nonexecutable_tempfile(self):
        from release_bundle import inspect_image_dependencies
        import subprocess
        container, volume = '8' * 64, '9' * 64
        content = b'x' * (4 * 1024 * 1024 + 17)
        sizes = []
        class Source(BytesIO):
            def read(self, size=-1):
                self.assert_chunk(size)
                return super().read(size)
            def assert_chunk(self, size):
                if not 0 < size <= 1024 * 1024:
                    raise AssertionError('binary read must use bounded chunks')
                sizes.append(size)
        binary_paths = ['otelcol-contrib', 'usr/local/bin/supervisor-config',
                        'usr/local/bin/gosu', 'opt/clicksec/bin/age',
                        'opt/clicksec/bin/age-keygen']
        members = [tarfile.TarInfo(name) for name in binary_paths]
        for member in members:
            member.size = len(content)
        class Archive:
            def __enter__(self):
                return self
            def __exit__(self, *_args):
                pass
            def __iter__(self):
                return iter(members)
            def extractfile(self, item):
                self.item = item
                return Source(content)
        class Process:
            stdout = BytesIO()
            def wait(self):
                return 0
            def poll(self):
                return 0
        def inspect_binary(arguments, **kwargs):
            self.assertEqual(arguments[:3], ['/usr/bin/go', 'version', '-m'])
            binary = Path(arguments[3])
            self.assertEqual(binary.stat().st_size, len(content))
            self.assertFalse(binary.stat().st_mode & 0o111)
            self.assertEqual(kwargs['env']['GOENV'], 'off')
            return subprocess.CompletedProcess(arguments, 0,
                (str(binary) + ': go1.26\n\tpath\texample.test/collector\n').encode(), b'')
        with tempfile.TemporaryDirectory() as directory:
            with (
                patch('release_bundle._docker', side_effect=[container.encode(), (volume + '\n').encode(), b'', b'', b'']) as docker,
                patch('release_bundle.subprocess.Popen', return_value=Process()),
                patch('release_bundle.tarfile.open', return_value=Archive()),
                patch('release_bundle.shutil.which', return_value='/usr/bin/go'),
                patch('release_bundle.subprocess.run', side_effect=inspect_binary),
            ):
                result = inspect_image_dependencies('sha256:' + '7' * 64, Path(directory))
            self.assertEqual(list(Path(directory).iterdir()), [])
        self.assertEqual({item['path'] for item in result['goBinaries']}, set(binary_paths))
        binary = result['goBinaries'][0]
        self.assertEqual(binary['bytes'], len(content))
        self.assertEqual(binary['sha256'], hashlib.sha256(content).hexdigest())
        self.assertEqual(binary['toolchain'], 'go1.26')
        self.assertGreater(len(sizes), 4)
        self.assertEqual(result['anonymousVolumeIds'], [volume])
        self.assertIn(['rm', '-v', container], [call.args[0] for call in docker.call_args_list])

    def test_inventory_parser_failure_kills_export_and_removes_owned_anonymous_volumes(self):
        from release_bundle import inspect_image_dependencies
        container, volume = '8' * 64, '9' * 64
        data = BytesIO()
        with tarfile.open(fileobj=data, mode='w') as archive:
            content = b'not-json'
            item = tarfile.TarInfo('app/node_modules/example/package.json')
            item.size = len(content)
            archive.addfile(item, BytesIO(content))
        data.seek(0)
        class Process:
            stdout = data
            killed = False
            waited = False
            def wait(self):
                self.waited = True
                return -9
            def poll(self):
                return -9 if self.killed else None
            def kill(self):
                self.killed = True
        process = Process()
        with tempfile.TemporaryDirectory() as directory:
            with (
                patch('release_bundle._docker', side_effect=[container.encode(), (volume + '\n').encode(), b'', b'', b'']) as docker,
                patch('release_bundle.subprocess.Popen', return_value=process),
            ):
                with self.assertRaises(json.JSONDecodeError):
                    inspect_image_dependencies('sha256:' + '7' * 64, Path(directory))
            self.assertEqual(list(Path(directory).iterdir()), [])
        self.assertTrue(process.killed)
        self.assertTrue(process.waited)
        self.assertIn(['rm', '-v', container], [call.args[0] for call in docker.call_args_list])

    def test_inventory_export_failure_removes_owned_anonymous_volumes(self):
        from release_bundle import inspect_image_dependencies
        container = '8' * 64
        data = BytesIO()
        with tarfile.open(fileobj=data, mode='w'):
            pass
        data.seek(0)
        class Process:
            stdout = data
            def wait(self):
                return 2
            def poll(self):
                return 2
        with tempfile.TemporaryDirectory() as directory:
            with (
                patch('release_bundle._docker', side_effect=[container.encode(), b'', b'', b'']) as docker,
                patch('release_bundle.subprocess.Popen', return_value=Process()),
            ):
                with self.assertRaisesRegex(RuntimeError, 'export failed'):
                    inspect_image_dependencies('sha256:' + '7' * 64, Path(directory))
        self.assertIn(['rm', '-v', container], [call.args[0] for call in docker.call_args_list])

    def test_inventory_keeps_text_metadata_bound_before_content_read(self):
        from release_bundle import inspect_image_dependencies
        container = '8' * 64
        member = tarfile.TarInfo('licenses/example/LICENSE')
        member.size = 16 * 1024 * 1024 + 1
        class Archive:
            def __enter__(self):
                return self
            def __exit__(self, *_args):
                pass
            def __iter__(self):
                return iter([member])
            def extractfile(self, _item):
                raise AssertionError('oversized text must be refused before read')
        class Process:
            stdout = BytesIO()
            def wait(self):
                return 0
            def poll(self):
                return 0
        with tempfile.TemporaryDirectory() as directory:
            with (
                patch('release_bundle._docker', side_effect=[container.encode(), b'', b'', b'']) as docker,
                patch('release_bundle.subprocess.Popen', return_value=Process()),
                patch('release_bundle.tarfile.open', return_value=Archive()),
            ):
                with self.assertRaisesRegex(ValueError, 'parser bound'):
                    inspect_image_dependencies('sha256:' + '7' * 64, Path(directory))
        self.assertIn(['rm', '-v', container], [call.args[0] for call in docker.call_args_list])

    def test_seal_emits_out_of_band_sha256sums_digest(self):
        from release_bundle import main

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in (
                'manifest.json',
                'release.env',
                'release_bundle.py',
                'images.tar',
                'source.tar.gz',
            ):
                (root / name).write_bytes(('fixture:' + name).encode())

            output = StringIO()
            with (
                patch('release_bundle.validate_bundle'),
                patch.object(sys, 'argv', [
                    'release_bundle.py',
                    'seal',
                    str(root),
                ]),
                redirect_stdout(output),
            ):
                main()

            checksum_path = root / 'SHA256SUMS'
            lines = checksum_path.read_text().splitlines()
            self.assertEqual(
                [line.split('  ', 1)[1] for line in lines],
                [
                    'manifest.json',
                    'release.env',
                    'release_bundle.py',
                    'images.tar',
                    'source.tar.gz',
                ],
            )
            self.assertEqual(
                output.getvalue(),
                'release_checksums_sha256='
                + hashlib.sha256(checksum_path.read_bytes()).hexdigest()
                + '\n',
            )

    def test_journald_release_reference_is_one_canonical_digest(self):
        digest = 'a' * 64
        self.assertTrue(is_canonical_digest_reference(
            f'registry.example.test/clicksec/journald@sha256:{digest}',
        ))
        for reference in [
            f'https://registry.example.test/clicksec/journald@sha256:{digest}',
            f'registry.example.test/clicksec/journald:latest@sha256:{digest}',
            f'registry.example.test//clicksec/journald@sha256:{digest}',
            f'registry.example.test/clicksec/journald/@sha256:{digest}',
            f'registry.example.test/clicksec/journald@sha256:{digest}/extra',
            f'REGISTRY.example.test/clicksec/journald@sha256:{digest}',
            f'registry..example.test/clicksec/journald@sha256:{digest}',
            f'registry.example.test:70000/clicksec/journald@sha256:{digest}',
            f'registry.example.test/clicksec/journald-@sha256:{digest}',
        ]:
            with self.subTest(reference=reference):
                self.assertFalse(is_canonical_digest_reference(reference))

    def test_inventory_refuses_unpinned_journald_release_service(self):
        image_id = 'sha256:' + '8' * 64
        reference = 'clicksec/linux-agent-journald:local'
        with self.assertRaisesRegex(ValueError, 'canonical digest'):
            build_inventory(
                {reference: image(image_id)},
                VERSION,
                REVISION,
                services={'linux-agent-journald': reference},
            )

    def test_release_inspection_preserves_rendered_compose_service_identities(self):
        gateway_id = 'sha256:' + '8' * 64
        edge_id = 'sha256:' + '9' * 64
        gateway = f'registry.example.test/clicksec/gateway:rc1@{gateway_id}'
        edge = f'registry.example.test/clicksec/edge:rc1@{edge_id}'
        compose = {
            'services': {
                'otel-collector': {'image': gateway},
                'otel-collector-edge': {'image': edge},
            },
        }

        def docker(arguments, **_kwargs):
            if arguments[-3:] == ['config', '--format', 'json']:
                return json.dumps(compose).encode()
            if arguments[:2] == ['image', 'inspect']:
                self.assertEqual(arguments[2], '--format')
                self.assertNotIn('.Config.Env', arguments[3])
                reference = arguments[-1]
                image_id = gateway_id if reference == gateway else edge_id
                return json.dumps([image(image_id)]).encode()
            self.fail(f'unexpected docker arguments: {arguments}')

        with patch('release_bundle._docker', side_effect=docker):
            images, services = _inspect_release_images()

        self.assertEqual(set(images), {gateway, edge})
        self.assertEqual(
            services,
            {'otel-collector': gateway, 'otel-collector-edge': edge},
        )

    def test_inventory_requires_consistent_release_identity_and_sorts_images(self):
        app_id = 'sha256:' + '1' * 64
        collector_id = 'sha256:' + '2' * 64
        mongo_id = 'sha256:' + '3' * 64
        inventory = build_inventory(
            {
                f'mongo:5@{mongo_id}': image(mongo_id, labeled=False),
                'clicksec-reference/otel-collector-edge:local': image(collector_id),
                'clicksec-reference/app:local': image(app_id),
                'clicksec-reference/otel-collector:local': image(collector_id),
            },
            VERSION,
            REVISION,
            services={
                'app': 'clicksec-reference/app:local',
                'otel-collector': 'clicksec-reference/otel-collector:local',
                'otel-collector-edge':
                    'clicksec-reference/otel-collector-edge:local',
            },
        )

        self.assertEqual(inventory['release'], {'version': VERSION, 'revision': REVISION})
        self.assertEqual(
            [item['id'] for item in inventory['images']],
            [app_id, collector_id, mongo_id],
        )
        self.assertEqual(
            inventory['images'][1]['references'],
            [
                'clicksec-reference/otel-collector-edge:local',
                'clicksec-reference/otel-collector:local',
            ],
        )
        self.assertEqual(
            inventory['images'][2]['loadReferences'],
            ['mongo:clicksec-offline-' + '3' * 64],
        )

    def test_inventory_refuses_missing_release_labels(self):
        details = image('sha256:' + '4' * 64, labeled=False)
        with self.assertRaisesRegex(ValueError, 'missing release label'):
            build_inventory(
                {'clicksec-reference/app:local': details},
                VERSION,
                REVISION,
                services={'app': 'clicksec-reference/app:local'},
            )

    def test_inventory_requires_a_service_identity_map(self):
        details = image('sha256:' + '4' * 64)
        with self.assertRaisesRegex(ValueError, 'service image mapping'):
            build_inventory(
                {'clicksec-reference/app:local': details},
                VERSION,
                REVISION,
            )

    def test_release_environment_uses_restorable_external_tags(self):
        gateway_id = 'sha256:' + '4' * 64
        edge_id = 'sha256:' + '5' * 64
        gateway = f'registry.example.test/clicksec/gateway:rc1@{gateway_id}'
        edge = f'registry.example.test/clicksec/edge:rc1@{edge_id}'
        journald_id = 'sha256:' + '6' * 64
        journald = (
            'registry.example.test/clicksec/journald@sha256:' + '6' * 64
        )
        inventory = build_inventory(
            {
                'clicksec-reference/mongo:local': image('sha256:' + '1' * 64),
                'clicksec-reference/clickhouse:local': image('sha256:' + '2' * 64),
                'clicksec-reference/rustfs:local': image('sha256:' + '3' * 64),
                gateway: image(gateway_id),
                edge: image(edge_id),
                journald: image(journald_id),
            },
            VERSION,
            REVISION,
            services={
                'ch-server': 'clicksec-reference/clickhouse:local',
                'db': 'clicksec-reference/mongo:local',
                'otel-collector': gateway,
                'otel-collector-edge': edge,
                'linux-agent-journald': journald,
                'rustfs': 'clicksec-reference/rustfs:local',
            },
        )

        self.assertEqual(
            build_release_environment(inventory),
            {
                'CLICKSEC_CLICKHOUSE_IMAGE': 'clicksec-reference/clickhouse:local',
                'CLICKSEC_REFERENCE_EDGE_IMAGE':
                    'registry.example.test/clicksec/edge:clicksec-offline-' + '5' * 64,
                'CLICKSEC_REFERENCE_GATEWAY_IMAGE':
                    'registry.example.test/clicksec/gateway:clicksec-offline-' + '4' * 64,
                'CLICKSEC_MONGO_IMAGE': 'clicksec-reference/mongo:local',
                'CLICKSEC_JOURNALD_IMAGE':
                    'registry.example.test/clicksec/journald:clicksec-offline-'
                    + '6' * 64,
                'CLICKSEC_RUSTFS_IMAGE': 'clicksec-reference/rustfs:local',
            },
        )

    def test_release_environment_keeps_distinct_digests_from_one_repository(self):
        gateway_id = 'sha256:' + '4' * 64
        edge_id = 'sha256:' + '5' * 64
        repository = 'registry.example.test/clicksec/collector'
        gateway = f'{repository}@{gateway_id}'
        edge = f'{repository}@{edge_id}'
        journald_id = 'sha256:' + '6' * 64
        journald = (
            'registry.example.test/clicksec/journald@sha256:' + '6' * 64
        )
        inventory = build_inventory(
            {
                'clicksec-reference/mongo:local': image('sha256:' + '1' * 64),
                'clicksec-reference/clickhouse:local': image('sha256:' + '2' * 64),
                'clicksec-reference/rustfs:local': image('sha256:' + '3' * 64),
                gateway: image(gateway_id),
                edge: image(edge_id),
                journald: image(journald_id),
            },
            VERSION,
            REVISION,
            services={
                'ch-server': 'clicksec-reference/clickhouse:local',
                'db': 'clicksec-reference/mongo:local',
                'otel-collector': gateway,
                'otel-collector-edge': edge,
                'linux-agent-journald': journald,
                'rustfs': 'clicksec-reference/rustfs:local',
            },
        )

        environment = build_release_environment(inventory)
        self.assertNotEqual(
            environment['CLICKSEC_REFERENCE_GATEWAY_IMAGE'],
            environment['CLICKSEC_REFERENCE_EDGE_IMAGE'],
        )
        self.assertEqual(
            environment['CLICKSEC_REFERENCE_GATEWAY_IMAGE'],
            repository + ':clicksec-offline-' + '4' * 64,
        )
        self.assertEqual(
            environment['CLICKSEC_REFERENCE_EDGE_IMAGE'],
            repository + ':clicksec-offline-' + '5' * 64,
        )

    def test_inventory_refuses_mismatched_release_identity(self):
        details = image('sha256:' + '4' * 64, revision='b' * 40)
        with self.assertRaisesRegex(ValueError, 'release identity mismatch'):
            build_inventory(
                {'clicksec-reference/app:local': details},
                VERSION,
                REVISION,
                services={'app': 'clicksec-reference/app:local'},
            )

    def test_images_must_name_the_source_address_that_is_set(self):
        reference = 'clicksec-reference/app:local'
        images = {reference: image('sha256:' + '4' * 64)}

        def inventory(address):
            with patch.dict(os.environ, CLICKSEC_SOURCE_URL=address):
                return build_inventory(images, VERSION, REVISION, services={'app': reference})

        self.assertEqual(inventory(SOURCE)['images'][0]['releaseLabels']['source'], SOURCE)
        with self.assertRaisesRegex(ValueError, 'release identity mismatch'):
            inventory('https://elsewhere.example.test/clicksec.git')
        with self.assertRaisesRegex(ValueError, 'CLICKSEC_SOURCE_URL is not set'):
            inventory('')
        with patch.dict(os.environ):
            del os.environ['CLICKSEC_SOURCE_URL']
            with self.assertRaisesRegex(ValueError, 'CLICKSEC_SOURCE_URL is not set'):
                build_inventory(images, VERSION, REVISION, services={'app': reference})

    def test_inventory_enforces_provenance_for_external_first_party_service(self):
        image_id = 'sha256:' + '8' * 64
        reference = f'registry.example.test/vendor/collector:rc1@{image_id}'
        for details, message in [
            (image(image_id, labeled=False), 'missing release label'),
            (image(image_id, revision='b' * 40), 'release identity mismatch'),
        ]:
            with self.subTest(message=message):
                with self.assertRaisesRegex(ValueError, message):
                    build_inventory(
                        {reference: details},
                        VERSION,
                        REVISION,
                        services={'otel-collector': reference},
                    )

    def test_bundle_validation_detects_tampering_and_unsafe_names(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = root / 'images.tar'
            with tarfile.open(archive, 'w') as bundle:
                payload = b'layer'
                member = tarfile.TarInfo('layer')
                member.size = len(payload)
                bundle.addfile(member, BytesIO(payload))
            gateway_id = 'sha256:' + '6' * 64
            edge_id = 'sha256:' + '7' * 64
            gateway = f'registry.example.test/clicksec/gateway:rc1@{gateway_id}'
            edge = f'registry.example.test/clicksec/edge:rc1@{edge_id}'
            journald_id = 'sha256:' + '8' * 64
            journald = (
                'registry.example.test/clicksec/journald@sha256:' + '8' * 64
            )
            inventory = build_inventory(
                {
                    'clicksec-reference/app:local': image('sha256:' + '5' * 64),
                    'clicksec-reference/clickhouse:local':
                        image('sha256:' + '1' * 64),
                    'clicksec-reference/mongo:local': image('sha256:' + '2' * 64),
                    'clicksec-reference/rustfs:local': image('sha256:' + '3' * 64),
                    gateway: image(gateway_id),
                    edge: image(edge_id),
                    journald: image(journald_id),
                },
                VERSION,
                REVISION,
                services={
                    'ch-server': 'clicksec-reference/clickhouse:local',
                    'db': 'clicksec-reference/mongo:local',
                    'otel-collector': gateway,
                    'otel-collector-edge': edge,
                    'linux-agent-journald': journald,
                    'rustfs': 'clicksec-reference/rustfs:local',
                },
            )
            from release_bundle import sha256

            environment = root / 'release.env'
            expected_environment = build_release_environment(inventory)
            environment.write_text(
                ''.join(
                    f'{name}={reference}\n'
                    for name, reference in expected_environment.items()
                ),
            )
            loader = root / 'release_bundle.py'
            loader.write_text('#!/usr/bin/env python3\n# portable test loader\n')

            manifest = {
                'version': 1,
                **inventory,
                'archive': {'name': 'images.tar', 'sha256': sha256(archive)},
                'environment': {
                    'name': 'release.env',
                    'sha256': sha256(environment),
                },
                'loader': {
                    'name': 'release_bundle.py',
                    'sha256': sha256(loader),
                },
            }
            (root / 'manifest.json').write_text(json.dumps(manifest))
            self.assertEqual(validate_bundle(root)['release']['revision'], REVISION)

            def docker(arguments, **_kwargs):
                if arguments[:2] == ['image', 'load']:
                    return b''
                if arguments[:2] == ['image', 'inspect']:
                    self.assertEqual(arguments[2], '--format')
                    self.assertNotIn('.Config.Env', arguments[3])
                    reference = arguments[-1]
                    item = next(
                        candidate
                        for candidate in inventory['images']
                        if reference in candidate['loadReferences']
                    )
                    return json.dumps([image(item['id'])]).encode()
                self.fail(f'unexpected docker arguments: {arguments}')

            with patch('release_bundle._docker', side_effect=docker):
                self.assertEqual(
                    load_bundle(root)['release']['revision'],
                    REVISION,
                )

            loader.write_text('#!/usr/bin/env python3\n# tampered loader\n')
            with self.assertRaisesRegex(ValueError, 'loader checksum'):
                validate_bundle(root)
            loader.write_text('#!/usr/bin/env python3\n# portable test loader\n')

            gateway_mapping = (
                'CLICKSEC_REFERENCE_GATEWAY_IMAGE='
                + expected_environment['CLICKSEC_REFERENCE_GATEWAY_IMAGE']
            )
            edge_mapping = (
                'CLICKSEC_REFERENCE_GATEWAY_IMAGE='
                + expected_environment['CLICKSEC_REFERENCE_EDGE_IMAGE']
            )
            environment.write_text(
                environment.read_text().replace(gateway_mapping, edge_mapping),
            )
            manifest['environment']['sha256'] = sha256(environment)
            (root / 'manifest.json').write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, 'mapping'):
                validate_bundle(root)

            environment.write_text(
                environment.read_text().replace(edge_mapping, gateway_mapping),
            )
            manifest['environment']['sha256'] = sha256(environment)
            (root / 'manifest.json').write_text(json.dumps(manifest))

            archive.write_bytes(b'tampered')
            with self.assertRaisesRegex(ValueError, 'checksum'):
                validate_bundle(root)

            manifest['archive']['name'] = '../images.tar'
            (root / 'manifest.json').write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, 'filename'):
                validate_bundle(root)


if __name__ == '__main__':
    unittest.main()
