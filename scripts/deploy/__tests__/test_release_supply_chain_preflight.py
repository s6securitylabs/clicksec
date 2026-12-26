import ast
import copy
import hashlib
import gzip
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zlib
from contextlib import redirect_stdout
from dataclasses import replace
from io import BytesIO
from io import StringIO
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))

from release_supply_chain_preflight import (
    Limits, Policy, PreflightError, main, preflight, read_archive,
)


REVISION = 'a' * 40
VERSION = 'offline-fixture-1'
SOURCE = 'https://source.example.test/clicksec.git'
CAPTURED = '2026-10-07T10:00:00Z'
AS_OF = '2026-10-07T10:05:00Z'


def setUpModule():
    setting = patch.dict(os.environ, CLICKSEC_SOURCE_URL=SOURCE)
    setting.start()
    unittest.addModuleCleanup(setting.stop)
NOTICE = 'usr/share/doc/fixture/copyright'
OFFLINE_IMAGES = {
    'ch-server': 'CLICKSEC_CLICKHOUSE_IMAGE', 'db': 'CLICKSEC_MONGO_IMAGE',
    'otel-collector': 'CLICKSEC_REFERENCE_GATEWAY_IMAGE',
    'otel-collector-edge': 'CLICKSEC_REFERENCE_EDGE_IMAGE',
    'linux-agent-journald': 'CLICKSEC_JOURNALD_IMAGE', 'rustfs': 'CLICKSEC_RUSTFS_IMAGE',
}


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def archive(members):
    output = BytesIO()
    with tarfile.open(fileobj=output, mode='w') as stream:
        for name, data in members:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            stream.addfile(info, BytesIO(data))
    return output.getvalue()


class Fixture:
    def __init__(self, root):
        self.root = root
        self.evidence_root = root / 'evidence'
        self.evidence_root.mkdir()
        self.notice = b'Fixture license notice: MIT\n'
        self.layer = archive([(NOTICE, self.notice)])
        self.config = encode({
            'os': 'linux', 'architecture': 'amd64',
            'rootfs': {'type': 'layers', 'diff_ids': [digest(self.layer)]},
            'config': {'Labels': {
                'org.opencontainers.image.source': SOURCE,
                'org.opencontainers.image.revision': REVISION,
                'org.opencontainers.image.version': VERSION,
            }},
        })
        self.image_id = digest(self.config)
        self.config_name = self.image_id.removeprefix('sha256:') + '.json'
        self.manifest = {
            'version': 1,
            'release': {'revision': REVISION, 'version': VERSION},
            'archive': {'name': 'images.tar'},
            'images': [{
                'id': self.image_id,
                'references': ['fixture/app:local'],
                'loadReferences': ['fixture/app:local'],
                'repoDigests': [],
                'releaseLabels': {'revision': REVISION, 'version': VERSION, 'source': SOURCE},
            }],
            'services': {'app': 'fixture/app:local', 'init': 'fixture/app:local'},
        }
        self.refresh_references()
        self.set_docker_archive()
        self.subject = {'configDigest': self.image_id, 'platform': 'linux/amd64',
                        'revision': REVISION, 'version': VERSION}
        self.sbom = {
            'descriptor': {'name': 'syft', 'version': 'fixture-1'},
            'source': {'type': 'image', 'metadata': {'imageID': self.image_id}},
            'artifacts': [{'id': 'package-1', 'name': 'fixture', 'version': '1',
                           'licenses': [{'spdxExpression': 'MIT'}]}],
        }
        self.grype = {
            'descriptor': {
                'name': 'grype', 'version': 'fixture-1', 'timestamp': CAPTURED,
                'db': {'status': {'built': '2026-10-07T09:00:00Z',
                                  'valid': True, 'schemaVersion': 'fixture-1'}},
            },
            'source': {'type': 'image', 'target': {'imageID': self.image_id}},
            'matches': [{'vulnerability': {'id': 'fixture-CVE', 'severity': 'High'}}],
        }
        self.licenses = {
            'schemaVersion': 1, 'subject': dict(self.subject),
            'packages': [{'artifactId': 'package-1', 'name': 'fixture',
                          'version': '1', 'licenses': ['MIT'],
                          'noticePaths': [NOTICE]}],
        }
        self.notices = {
            'schemaVersion': 1, 'subject': dict(self.subject),
            'files': [{'path': NOTICE, 'sha256': digest(self.notice)}],
        }
        self.index = {
            'schemaVersion': 1,
            'release': {'revision': REVISION, 'version': VERSION},
            'images': [{'imageId': self.image_id, 'platform': 'linux/amd64',
                        'capturedAt': CAPTURED}],
        }
        self.save()

    def set_docker_archive(self, layer=None, extra=None):
        members = [
            ('manifest.json', encode([{'Config': self.config_name,
                                      'RepoTags': self.manifest['images'][0]['loadReferences'],
                                      'Layers': ['layer/layer.tar']} ])),
            (self.config_name, self.config),
            ('layer/layer.tar', self.layer if layer is None else layer),
        ]
        members.extend(extra or [])
        (self.root / 'images.tar').write_bytes(archive(members))

    def refresh_references(self):
        self.offline_tag = 'fixture/app:clicksec-offline-' + self.image_id[7:]
        pinned = 'fixture/app@' + self.image_id
        image = self.manifest['images'][0]
        image['references'] = sorted(['fixture/app:local', pinned])
        image['loadReferences'] = sorted(['fixture/app:local', self.offline_tag])
        image['repoDigests'] = [pinned]
        for service in OFFLINE_IMAGES:
            self.manifest['services'][service] = pinned if service == 'linux-agent-journald' \
                else 'fixture/app:local'

    def set_layers(self, layers):
        config = json.loads(self.config)
        config['rootfs']['diff_ids'] = [digest(layer) for layer in layers]
        self.config = encode(config)
        self.image_id = digest(self.config)
        self.config_name = self.image_id[7:] + '.json'
        self.refresh_references()
        self.manifest['images'][0]['id'] = self.image_id
        self.index['images'][0]['imageId'] = self.image_id
        self.subject['configDigest'] = self.image_id
        self.sbom['source']['metadata']['imageID'] = self.image_id
        self.grype['source']['target']['imageID'] = self.image_id
        self.licenses['subject'] = dict(self.subject)
        self.notices['subject'] = dict(self.subject)
        names = [f'layer{position}/layer.tar' for position in range(len(layers))]
        members = [('manifest.json', encode([{'Config': self.config_name,
                                              'RepoTags': self.manifest['images'][0]['loadReferences'],
                                              'Layers': names}])),
                   (self.config_name, self.config)]
        members.extend(zip(names, layers))
        (self.root / 'images.tar').write_bytes(archive(members))
        self.save()

    def write_report_bytes(self, kind, data):
        (self.evidence_root / (kind + '.json')).write_bytes(data)
        self.index['images'][0][kind]['sha256'] = digest(data)
        self.save_index()

    def save_index(self):
        data = encode(self.index)
        self.index_path.write_bytes(data)
        self.index_sha256 = digest(data)[7:]

    def save(self):
        self.manifest['archive']['sha256'] = digest(
            (self.root / 'images.tar').read_bytes(),
        ).removeprefix('sha256:')
        environment = ''.join(variable + '=' + (self.offline_tag
                               if service == 'linux-agent-journald' else 'fixture/app:local')
                               + '\n' for service, variable in sorted(OFFLINE_IMAGES.items()))
        (self.root / 'release.env').write_text(environment)
        for name in ('release_bundle.py', 'source.tar.gz'):
            (self.root / name).write_bytes(b'offline-fixture-only')
        for kind, name in [('environment', 'release.env'), ('loader', 'release_bundle.py')]:
            self.manifest[kind] = {'name': name, 'sha256': digest(
                (self.root / name).read_bytes())[7:]}
        (self.root / 'manifest.json').write_bytes(encode(self.manifest))
        self.seal()
        row = self.index['images'][0]
        for kind in ('sbom', 'grype', 'licenses', 'notices'):
            data = encode(getattr(self, kind))
            name = kind + '.json'
            (self.evidence_root / name).write_bytes(data)
            row[kind] = {'path': name, 'sha256': digest(data)}
        data = encode(self.index)
        self.index_path = self.evidence_root / 'index.json'
        self.index_path.write_bytes(data)
        self.index_sha256 = digest(data).removeprefix('sha256:')

    def seal(self):
        names = ['manifest.json', 'release.env', 'release_bundle.py',
                 'images.tar', 'source.tar.gz']
        checksums = ''.join(
            digest((self.root / name).read_bytes()).removeprefix('sha256:')
            + '  ' + name + '\n' for name in names
        ).encode()
        (self.root / 'SHA256SUMS').write_bytes(checksums)
        self.checksums_sha256 = digest(checksums).removeprefix('sha256:')

    def set_oci_archive(self, layers=None, *, layer_media_type=None, layer_bytes=None,
                        root_media_type=None, descriptor_platform=None,
                        nested_depth=1, reference_annotation='org.opencontainers.image.ref.name'):
        layer_media_type = layer_media_type or 'application/vnd.oci.image.layer.v1.tar+gzip'
        source_layers = layers or [self.layer]
        compressed_layers = layer_bytes if layer_bytes is not None else [
            gzip.compress(layer, mtime=0) if layer_media_type.endswith('+gzip') else layer
            for layer in source_layers]
        manifest = encode({
            'schemaVersion': 2,
            'mediaType': 'application/vnd.oci.image.manifest.v1+json',
            'config': {'mediaType': 'application/vnd.oci.image.config.v1+json',
                       'digest': self.image_id, 'size': len(self.config)},
            'layers': [{'mediaType': layer_media_type,
                        'digest': digest(compressed), 'size': len(compressed)}
                       for compressed in compressed_layers],
        })
        manifest_digest = digest(manifest)
        nested = encode({
            'schemaVersion': 2,
            'mediaType': 'application/vnd.oci.image.index.v1+json',
            'manifests': [{'mediaType': 'application/vnd.oci.image.manifest.v1+json',
                           'digest': manifest_digest, 'size': len(manifest),
                           'annotations': {reference_annotation: self.offline_tag},
                           'platform': descriptor_platform or {'os': 'linux', 'architecture': 'amd64'}}],
        })
        nested_digest = digest(nested)
        nested_documents = [nested]
        for _ in range(nested_depth - 1):
            nested = encode({
                'schemaVersion': 2,
                'mediaType': 'application/vnd.oci.image.index.v1+json',
                'manifests': [{'mediaType': 'application/vnd.oci.image.index.v1+json',
                               'digest': digest(nested), 'size': len(nested)}],
            })
            nested_documents.append(nested)
        nested_digest = digest(nested)
        index = encode({
            'schemaVersion': 2,
            'manifests': [{'mediaType': 'application/vnd.oci.image.index.v1+json',
                           'digest': nested_digest, 'size': len(nested),
                           'annotations': {reference_annotation:
                                           'fixture/app:local'}}],
            **({'mediaType': root_media_type} if root_media_type else {}),
        })
        members = [('oci-layout', encode({'imageLayoutVersion': '1.0.0'})),
                   ('index.json', index)]
        for data in dict.fromkeys([self.config, *compressed_layers, manifest, *nested_documents]):
            members.append(('blobs/sha256/' + digest(data)[7:], data))
        self.oci_members = members
        self.manifest_digest = manifest_digest
        self.nested_digest = nested_digest
        (self.root / 'images.tar').write_bytes(archive(members))
        # Inventory uses an index ID, scanners use the actual config and manifest.
        self.manifest['images'][0]['id'] = nested_digest
        self.index['images'][0]['imageId'] = nested_digest
        self.subject['manifestDigest'] = manifest_digest
        for report in (self.licenses, self.notices):
            report['subject'] = dict(self.subject)
        self.sbom['source']['metadata']['manifestDigest'] = manifest_digest
        self.grype['source']['target']['manifestDigest'] = manifest_digest
        self.save()

    def add_third_party_image(self, *, labels=None, omit_labels=False):
        configuration = {} if omit_labels else {'Labels': labels}
        config = encode({
            'os': 'linux', 'architecture': 'amd64',
            'rootfs': {'type': 'layers', 'diff_ids': [digest(self.layer)]},
            'config': configuration,
            'history': [{'created_by': 'independent third-party synthetic image'}],
        })
        identity = digest(config)
        reference = 'fixture/kafka:local'
        image = {'id': identity, 'references': [reference], 'loadReferences': [reference],
                 'repoDigests': ['fixture/kafka@' + identity], 'releaseLabels': {}}
        self.manifest['images'].append(image)
        self.manifest['services']['kafka'] = reference
        manifests = [
            {'Config': self.config_name, 'RepoTags': self.manifest['images'][0]['loadReferences'],
             'Layers': ['layer/layer.tar']},
            {'Config': identity[7:] + '.json', 'RepoTags': [reference],
             'Layers': ['third/layer.tar']},
        ]
        (self.root / 'images.tar').write_bytes(archive([
            ('manifest.json', encode(manifests)), (self.config_name, self.config),
            ('layer/layer.tar', self.layer), (identity[7:] + '.json', config),
            ('third/layer.tar', self.layer),
        ]))
        row = {'imageId': identity, 'platform': 'linux/amd64', 'capturedAt': CAPTURED}
        for kind in ('sbom', 'grype', 'licenses', 'notices'):
            report = copy.deepcopy(getattr(self, kind))
            if kind in ('sbom', 'grype'):
                report['source']['metadata' if kind == 'sbom' else 'target']['imageID'] = identity
            else:
                report['subject']['configDigest'] = identity
            data = encode(report)
            name = 'third-' + kind + '.json'
            (self.evidence_root / name).write_bytes(data)
            row[kind] = {'path': name, 'sha256': digest(data)}
        self.index['images'].append(row)
        self.save()
        return image

    def check(self, **kwargs):
        arguments = {
            'expected_revision': REVISION, 'expected_version': VERSION,
            'expected_checksums_sha256': self.checksums_sha256,
            'expected_evidence_sha256': self.index_sha256,
            'policy': Policy(as_of=AS_OF, max_report_age_seconds=600,
                             max_database_age_seconds=7200,
                             platform='linux/amd64'),
        }
        arguments.update(kwargs)
        return preflight(self.root, self.index_path, **arguments)


class SupplyChainPreflightTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.fixture = Fixture(Path(self.directory.name))

    def refusal(self, category, **kwargs):
        with self.assertRaises(PreflightError) as raised:
            self.fixture.check(**kwargs)
        self.assertEqual(raised.exception.category, category)

    def test_docker_archive_binds_shared_services_and_real_notice_bytes(self):
        result = self.fixture.check()
        self.assertEqual(result['status'], 'EVIDENCE_READY')
        self.assertEqual(result['serviceCount'], 8)
        self.assertEqual(len(result['images']), 1)
        self.assertEqual(result['images'][0]['configDigest'], self.fixture.image_id)
        self.assertEqual(result['images'][0]['vulnerabilityCounts']['High'], 1)
        self.assertEqual(result['images'][0]['noticeCount'], 1)
        self.assertIn('no security', result['scope'])

    def test_oci_index_manifest_config_and_compressed_layer_are_derived(self):
        self.fixture.set_oci_archive()
        result = self.fixture.check()
        self.assertEqual(result['images'][0]['imageId'], self.fixture.nested_digest)
        self.assertEqual(result['images'][0]['configDigest'], self.fixture.image_id)
        self.assertEqual(result['images'][0]['noticeCount'], 1)

    def test_wrong_sbom_subject_refuses_even_when_mutable_tag_matches(self):
        self.fixture.sbom['source']['metadata'].update(
            imageID='sha256:' + 'b' * 64, userInput='fixture/app:local')
        self.fixture.save()
        self.refusal('WRONG-SUBJECT')

    def test_wrong_grype_subject_refuses(self):
        self.fixture.grype['source']['target']['imageID'] = 'sha256:' + 'b' * 64
        self.fixture.save()
        self.refusal('WRONG-SUBJECT')

    def test_mutable_tag_without_image_id_cannot_establish_subject(self):
        self.fixture.sbom['source']['metadata'] = {'userInput': 'fixture/app:local'}
        self.fixture.save()
        self.refusal('WRONG-SUBJECT')

    def test_matching_caller_subjects_cannot_invent_an_archived_image(self):
        invented = 'sha256:' + 'b' * 64
        self.fixture.manifest['images'][0]['id'] = invented
        self.fixture.index['images'][0]['imageId'] = invented
        self.fixture.sbom['source']['metadata']['imageID'] = invented
        self.fixture.grype['source']['target']['imageID'] = invented
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_docker_report_manifest_without_actual_archive_manifest_refuses(self):
        self.fixture.sbom['source']['metadata']['manifestDigest'] = 'sha256:' + 'c' * 64
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_config_digest_cannot_masquerade_as_manifest_digest(self):
        self.fixture.set_oci_archive()
        self.fixture.sbom['source']['metadata']['manifestDigest'] = self.fixture.image_id
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_stale_release_revision_refuses(self):
        self.fixture.manifest['release']['revision'] = 'b' * 40
        self.fixture.save()
        self.refusal('STALE')

    def test_stale_evidence_release_version_refuses(self):
        self.fixture.index['release']['version'] = 'older-release'
        self.fixture.save()
        self.refusal('STALE')

    def test_stale_actual_config_labels_refuse(self):
        config = json.loads(self.fixture.config)
        config['config']['Labels']['org.opencontainers.image.revision'] = 'b' * 40
        self.fixture.config = encode(config)
        self.fixture.set_layers([self.fixture.layer])
        self.refusal('STALE')

    def test_exact_external_checksum_pin_is_required(self):
        self.refusal('WRONG-SUBJECT', expected_checksums_sha256='b' * 64)

    def test_exact_external_evidence_pin_is_required(self):
        self.refusal('WRONG-SUBJECT', expected_evidence_sha256='b' * 64)

    def test_changed_report_bytes_refuse_before_using_report(self):
        (self.fixture.evidence_root / 'sbom.json').write_bytes(b'{}')
        self.refusal('WRONG-SUBJECT')

    def test_missing_saved_sbom_refuses(self):
        (self.fixture.evidence_root / 'sbom.json').unlink()
        self.refusal('MISSING')

    def test_missing_notice_pointer_refuses(self):
        del self.fixture.index['images'][0]['notices']
        self.fixture.save_index()
        self.refusal('MISSING')

    def test_missing_saved_notice_file_refuses(self):
        (self.fixture.evidence_root / 'notices.json').unlink()
        self.refusal('MISSING')

    def test_notice_hash_is_checked_against_packaged_bytes(self):
        self.fixture.notices['files'][0]['sha256'] = digest(b'unrelated notice')
        self.fixture.save()
        self.refusal('WRONG-SUBJECT')

    def test_overwritten_lower_layer_notice_is_not_accepted(self):
        self.fixture.set_layers([self.fixture.layer, archive([(NOTICE, b'new contents')])])
        self.refusal('WRONG-SUBJECT')

    def test_whiteout_removes_lower_layer_notice(self):
        whiteout = NOTICE.rsplit('/', 1)[0] + '/.wh.copyright'
        self.fixture.set_layers([self.fixture.layer, archive([(whiteout, b'')])])
        self.refusal('MISSING')

    def test_nonempty_whiteout_is_malformed_not_accepted_as_image_evidence(self):
        self.fixture.set_layers([self.fixture.layer, archive([('elsewhere/.wh.file', b'bad')])])
        self.refusal('UNRESOLVED')

    def test_whiteout_with_dot_target_is_malformed(self):
        self.fixture.set_layers([self.fixture.layer, archive([('elsewhere/.wh..', b'')])])
        self.refusal('UNRESOLVED')

    def test_opaque_directory_removes_lower_layer_notice(self):
        opaque = NOTICE.rsplit('/', 1)[0] + '/.wh..wh..opq'
        self.fixture.set_layers([self.fixture.layer, archive([(opaque, b'')])])
        self.refusal('MISSING')

    def test_opaque_directory_preserves_new_same_layer_notice(self):
        opaque = NOTICE.rsplit('/', 1)[0] + '/.wh..wh..opq'
        # Whiteout appears after the new file in tar order; it masks only lower files.
        self.fixture.set_layers([
            self.fixture.layer, archive([(NOTICE, self.fixture.notice), (opaque, b'')])])
        self.assertEqual(self.fixture.check()['images'][0]['noticeCount'], 1)

    def test_parent_directory_replaced_with_file_hides_old_notice(self):
        parent = NOTICE.rsplit('/', 1)[0]
        self.fixture.set_layers([self.fixture.layer, archive([(parent, b'not a directory')])])
        self.refusal('MISSING')

    def test_notice_symlink_is_not_used_as_regular_file_provenance(self):
        output = BytesIO()
        with tarfile.open(fileobj=output, mode='w') as stream:
            info = tarfile.TarInfo(NOTICE)
            info.type = tarfile.SYMTYPE
            info.linkname = '/outside/notice'
            stream.addfile(info)
        self.fixture.set_layers([self.fixture.layer, output.getvalue()])
        self.refusal('UNRESOLVED')

    def test_package_coverage_cannot_use_unrelated_global_license_rows(self):
        self.fixture.licenses['packages'][0]['artifactId'] = 'other-package'
        self.fixture.save()
        self.refusal('WRONG-SUBJECT')

    def test_every_sbom_package_requires_license_coverage(self):
        self.fixture.sbom['artifacts'].append({
            'id': 'package-2', 'name': 'other', 'version': '1',
            'licenses': [{'spdxExpression': 'MIT'}],
        })
        self.fixture.save()
        self.refusal('MISSING')

    def test_unknown_package_license_remains_unresolved(self):
        self.fixture.sbom['artifacts'][0]['licenses'] = [{'value': 'NOASSERTION'}]
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_package_notice_mapping_is_required(self):
        self.fixture.licenses['packages'][0]['noticePaths'] = ['unrecorded/notice']
        self.fixture.save()
        self.refusal('MISSING')

    def test_service_missing_from_admitted_image_references_refuses(self):
        self.fixture.manifest['services']['foreign'] = 'foreign/app:local'
        self.fixture.save()
        self.refusal('MISSING')

    def test_duplicate_archived_image_is_ambiguous(self):
        duplicate = encode([{'Config': self.fixture.config_name,
                             'RepoTags': self.fixture.manifest['images'][0]['loadReferences'],
                             'Layers': ['layer/layer.tar']}] * 2)
        members = [('manifest.json', duplicate),
                   (self.fixture.config_name, self.fixture.config),
                   ('layer/layer.tar', self.fixture.layer)]
        (self.fixture.root / 'images.tar').write_bytes(archive(members))
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_wrong_layer_bytes_cannot_satisfy_config_rootfs_digest(self):
        self.fixture.set_docker_archive(layer=archive([(NOTICE, b'altered')]))
        self.fixture.save()
        self.refusal('WRONG-SUBJECT')

    def test_oci_blob_hash_is_verified_not_trusted_from_descriptor(self):
        self.fixture.set_oci_archive()
        members = [(name, b'altered' if name.endswith(self.fixture.manifest_digest[7:])
                    else data) for name, data in self.fixture.oci_members]
        (self.fixture.root / 'images.tar').write_bytes(archive(members))
        self.fixture.save()
        self.refusal('WRONG-SUBJECT')

    def test_report_capture_age_uses_explicit_caller_policy(self):
        self.refusal('STALE', policy=Policy(AS_OF, 299, 7200, 'linux/amd64'))

    def test_database_age_uses_explicit_caller_policy(self):
        self.refusal('STALE', policy=Policy(AS_OF, 600, 3899, 'linux/amd64'))

    def test_future_capture_refuses(self):
        self.fixture.index['images'][0]['capturedAt'] = '2026-10-07T11:00:00Z'
        self.fixture.grype['descriptor']['timestamp'] = '2026-10-07T11:00:00Z'
        self.fixture.save()
        self.refusal('STALE')

    def test_grype_timestamp_must_match_saved_capture(self):
        self.fixture.grype['descriptor']['timestamp'] = '2026-10-07T10:00:01Z'
        self.fixture.save()
        self.refusal('STALE')

    def test_missing_grype_matches_is_not_zero_findings(self):
        del self.fixture.grype['matches']
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_unavailable_scanner_version_refuses(self):
        self.fixture.sbom['descriptor']['version'] = '[not provided]'
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_archive_path_escape_refuses_without_extracting(self):
        self.fixture.set_docker_archive(extra=[('../escape', b'not written')])
        self.fixture.save()
        self.refusal('UNRESOLVED')
        self.assertFalse((self.fixture.root.parent / 'escape').exists())

    def test_report_path_escape_refuses(self):
        self.fixture.index['images'][0]['sbom']['path'] = '../manifest.json'
        self.fixture.save_index()
        self.refusal('UNRESOLVED')

    def test_report_symlink_refuses(self):
        sbom = self.fixture.evidence_root / 'sbom.json'
        target = self.fixture.root / 'outside.json'
        target.write_bytes(sbom.read_bytes())
        sbom.unlink()
        sbom.symlink_to(target)
        self.refusal('UNRESOLVED')

    def test_report_fifo_refuses_without_waiting_for_a_writer(self):
        path = self.fixture.evidence_root / 'sbom.json'
        path.unlink()
        os.mkfifo(path)
        command = [
            sys.executable, str(Path(__file__).parents[1] / 'release_supply_chain_preflight.py'),
            '--bundle', str(self.fixture.root), '--evidence', str(self.fixture.index_path),
            '--revision', REVISION, '--version', VERSION,
            '--checksums-sha256', self.fixture.checksums_sha256,
            '--evidence-sha256', self.fixture.index_sha256,
            '--as-of', AS_OF, '--platform', 'linux/amd64',
            '--max-report-age-seconds', '600', '--max-database-age-seconds', '7200',
        ]
        result = subprocess.run(command, capture_output=True, timeout=2,
                                env={'PYTHONDONTWRITEBYTECODE': '1',
                                     'CLICKSEC_SOURCE_URL': SOURCE}, check=False)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)['category'], 'UNRESOLVED')
        self.assertEqual(result.stderr, b'')

    def test_duplicate_archive_member_refuses(self):
        self.fixture.set_docker_archive(extra=[(self.fixture.config_name, self.fixture.config)])
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_duplicate_json_keys_refuse(self):
        self.fixture.write_report_bytes('sbom', b'{"source":{},"source":{}}')
        self.refusal('UNRESOLVED')

    def test_invalid_utf8_json_refuses(self):
        self.fixture.write_report_bytes('sbom', b'\xff')
        self.refusal('UNRESOLVED')

    def test_nonfinite_json_number_refuses(self):
        self.fixture.write_report_bytes('sbom', b'{"value":NaN}')
        self.refusal('UNRESOLVED')

    def test_json_depth_is_bounded(self):
        self.fixture.write_report_bytes('sbom', b'[' * 50 + b'0' + b']' * 50)
        self.refusal('UNRESOLVED')

    def test_bool_cannot_stand_in_for_schema_version(self):
        self.fixture.index['schemaVersion'] = True
        self.fixture.save_index()
        self.refusal('UNRESOLVED')

    def test_archive_size_bound_refuses_before_reading_archive_contents(self):
        self.refusal('UNRESOLVED', limits=replace(
            Limits(), max_archive_bytes=(self.fixture.root / 'images.tar').stat().st_size - 1))

    def test_archive_member_count_is_bounded(self):
        self.refusal('UNRESOLVED', limits=replace(Limits(), max_members=2))

    def test_expanded_gzip_layer_size_is_bounded(self):
        self.fixture.set_oci_archive()
        self.refusal('UNRESOLVED', limits=replace(Limits(), max_layer_bytes=1000))

    def test_repeated_oci_layer_descriptors_share_one_expansion_budget(self):
        self.fixture.set_layers([self.fixture.layer, self.fixture.layer])
        self.fixture.set_oci_archive([self.fixture.layer, self.fixture.layer])
        self.refusal('UNRESOLVED', limits=Limits(max_total_layer_bytes=len(self.fixture.layer)))

    def test_exact_aggregate_layer_budget_is_accepted(self):
        self.fixture.set_layers([self.fixture.layer, self.fixture.layer])
        self.fixture.set_oci_archive([self.fixture.layer, self.fixture.layer])
        result = self.fixture.check(limits=Limits(max_total_layer_bytes=2 * len(self.fixture.layer)))
        self.assertEqual(result['status'], 'EVIDENCE_READY')

    def test_expansion_budget_is_shared_across_distinct_oci_images(self):
        self.fixture.set_oci_archive()
        members = list(self.fixture.oci_members)
        config = json.loads(self.fixture.config)
        config['history'] = [{'created_by': 'second distinct image'}]
        config_bytes = encode(config)
        original_manifest = next(data for name, data in members
                                 if name.endswith(self.fixture.manifest_digest[7:]))
        manifest = json.loads(original_manifest)
        manifest['config'].update(digest=digest(config_bytes), size=len(config_bytes))
        manifest_bytes = encode(manifest)
        root_index = json.loads(dict(members)['index.json'])
        root_index['manifests'].append({
            'mediaType': 'application/vnd.oci.image.manifest.v1+json',
            'digest': digest(manifest_bytes), 'size': len(manifest_bytes),
        })
        members = [(name, encode(root_index) if name == 'index.json' else data)
                   for name, data in members]
        for data in [config_bytes, manifest_bytes]:
            members.append(('blobs/sha256/' + digest(data)[7:], data))
        with self.assertRaises(PreflightError) as raised:
            read_archive(archive(members), Limits(max_total_layer_bytes=len(self.fixture.layer)))
        self.assertEqual(raised.exception.category, 'UNRESOLVED')

    def test_docker_layers_share_the_aggregate_budget(self):
        self.fixture.set_layers([self.fixture.layer, self.fixture.layer])
        self.refusal('UNRESOLVED', limits=Limits(max_total_layer_bytes=len(self.fixture.layer)))

    def rewrite_manifest(self):
        (self.fixture.root / 'manifest.json').write_bytes(encode(self.fixture.manifest))
        self.fixture.seal()

    def test_manifest_environment_hash_must_bind_actual_sealed_environment(self):
        self.fixture.manifest['environment']['sha256'] = 'b' * 64
        self.rewrite_manifest()
        self.refusal('WRONG-SUBJECT')

    def test_manifest_loader_hash_must_bind_actual_sealed_loader(self):
        self.fixture.manifest['loader']['sha256'] = 'b' * 64
        self.rewrite_manifest()
        self.refusal('WRONG-SUBJECT')

    def test_manifest_environment_name_must_be_the_sealed_filename(self):
        self.fixture.manifest['environment']['name'] = '../release.env'
        self.rewrite_manifest()
        self.refusal('WRONG-SUBJECT')

    def test_resealed_conflicting_release_environment_cannot_be_evidence_ready(self):
        path = self.fixture.root / 'release.env'
        path.write_text(path.read_text().replace(
            'CLICKSEC_MONGO_IMAGE=fixture/app:local', 'CLICKSEC_MONGO_IMAGE=foreign/app:local'))
        self.fixture.manifest['environment']['sha256'] = digest(path.read_bytes())[7:]
        self.rewrite_manifest()
        self.refusal('WRONG-SUBJECT')

    def test_environment_duplicate_variable_refuses(self):
        path = self.fixture.root / 'release.env'
        path.write_text(path.read_text() + 'CLICKSEC_MONGO_IMAGE=fixture/app:local\n')
        self.fixture.manifest['environment']['sha256'] = digest(path.read_bytes())[7:]
        self.rewrite_manifest()
        self.refusal('UNRESOLVED')

    def test_required_offline_service_mapping_is_not_optional(self):
        del self.fixture.manifest['services']['db']
        self.rewrite_manifest()
        self.refusal('MISSING')

    def test_first_party_source_label_divergence_cannot_be_evidence_ready(self):
        config = json.loads(self.fixture.config)
        config['config']['Labels']['org.opencontainers.image.source'] = 'foreign source'
        self.fixture.config = encode(config)
        self.fixture.manifest['images'][0]['releaseLabels']['source'] = 'foreign source'
        self.fixture.set_layers([self.fixture.layer])
        self.refusal('WRONG-SUBJECT')

    def test_source_address_must_be_set_and_right(self):
        for address, category in [('https://elsewhere.example.test/clicksec.git', 'WRONG-SUBJECT'),
                                  ('', 'MISSING')]:
            with self.subTest(address=address), patch.dict(os.environ, CLICKSEC_SOURCE_URL=address):
                self.refusal(category)

    def test_existing_bundle_offline_contract_constants_have_not_drifted(self):
        import release_supply_chain_preflight as checker

        tree = ast.parse((Path(__file__).parents[1] / 'release_bundle.py').read_text())
        constants = {}
        for node in tree.body:
            if isinstance(node, ast.Assign) and len(node.targets) == 1:
                target = node.targets[0]
                if isinstance(target, ast.Name) and target.id in (
                        'OFFLINE_IMAGES', 'FIRST_PARTY_SERVICES', 'SEALED_FILES'):
                    constants[target.id] = ast.literal_eval(node.value)
                elif (isinstance(target, ast.Name) and target.id in ('REFERENCE', 'IDENTITY')
                      and isinstance(node.value, ast.Call)):
                    constants[target.id] = ast.literal_eval(node.value.args[0])
        self.assertEqual(checker.OFFLINE_IMAGES, constants['OFFLINE_IMAGES'])
        self.assertEqual(checker.FIRST_PARTY_SERVICES, constants['FIRST_PARTY_SERVICES'])
        self.assertEqual(checker.SEALED_FILES, set(constants['SEALED_FILES']))
        self.assertEqual(checker.REFERENCE.pattern, constants['REFERENCE'])
        self.assertEqual(checker.IDENTITY.pattern, constants['IDENTITY'])
        # Inspect the pure function's AST as data; never import or execute the producer.
        producer = next(node for node in tree.body if isinstance(node, ast.FunctionDef)
                        and node.name == '_load_reference')
        expected = ast.parse('''
def _load_reference(reference):
    """Return an image-ID-specific tag that Docker archives can restore."""
    if isinstance(reference, str) and IMAGE_ID.fullmatch(reference):
        return 'clicksec-offline/image:sha256-' + reference.removeprefix('sha256:')
    repository, separator, digest = reference.rpartition('@sha256:')
    if not separator:
        return reference
    if not re.fullmatch(r'[0-9a-f]{64}', digest):
        raise ValueError('invalid digest-pinned image reference')
    last_slash = repository.rfind('/')
    last_colon = repository.rfind(':')
    if last_colon > last_slash:
        repository = repository[:last_colon]
    return f'{repository}:clicksec-offline-{digest}'
''').body[0]
        self.assertEqual(ast.dump(producer), ast.dump(expected))
        for reference, restored in (
                ('sha256:' + 'c' * 64, 'clicksec-offline/image:sha256-' + 'c' * 64),
                ('fixture/app:local', 'fixture/app:local'),
                ('registry.example:5000/app@sha256:' + 'a' * 64,
                 'registry.example:5000/app:clicksec-offline-' + 'a' * 64),
                ('registry.example/app:old@sha256:' + 'b' * 64,
                 'registry.example/app:clicksec-offline-' + 'b' * 64)):
            self.assertEqual(checker.load_reference(reference), restored)

    def test_labelled_first_party_and_null_labels_third_party_are_both_admitted(self):
        self.fixture.add_third_party_image()
        result = self.fixture.check()
        self.assertEqual(result['status'], 'EVIDENCE_READY')
        self.assertEqual(result['serviceCount'], 9)
        self.assertEqual(len(result['images']), 2)
        self.assertEqual([image['noticeCount'] for image in result['images']], [1, 1])

    def test_third_party_config_may_omit_labels(self):
        self.fixture.add_third_party_image(omit_labels=True)
        self.assertEqual(len(self.fixture.check()['images']), 2)

    def test_third_party_config_may_have_empty_labels(self):
        self.fixture.add_third_party_image(labels={})
        self.assertEqual(len(self.fixture.check()['images']), 2)

    def test_third_party_labels_do_not_assert_clicksec_release_identity(self):
        self.fixture.add_third_party_image(labels={
            'org.opencontainers.image.version': 'vendor-release-2'})
        self.assertEqual(len(self.fixture.check()['images']), 2)

    def test_repo_digest_only_first_party_resolution_requires_source_labels(self):
        image = self.fixture.add_third_party_image(labels={
            'org.opencontainers.image.revision': REVISION,
            'org.opencontainers.image.version': VERSION,
            'org.opencontainers.image.source': 'foreign source'})
        image['releaseLabels'] = {'revision': REVISION, 'version': VERSION,
                                  'source': 'foreign source'}
        self.fixture.manifest['services']['clicksec-preview-runner'] = image['repoDigests'][0]
        self.fixture.save()
        self.refusal('WRONG-SUBJECT')

    def test_repo_digest_only_first_party_resolution_requires_release_labels(self):
        image = self.fixture.add_third_party_image()
        self.fixture.manifest['services']['clicksec-preview-runner'] = image['repoDigests'][0]
        self.fixture.save()
        self.refusal('STALE')

    def test_semver_build_metadata_matches_bundle_version_contract(self):
        version = '1.2.3+build.7'
        config = json.loads(self.fixture.config)
        config['config']['Labels']['org.opencontainers.image.version'] = version
        self.fixture.config = encode(config)
        self.fixture.manifest['release']['version'] = version
        self.fixture.manifest['images'][0]['releaseLabels']['version'] = version
        self.fixture.index['release']['version'] = version
        self.fixture.subject['version'] = version
        self.fixture.set_layers([self.fixture.layer])
        result = self.fixture.check(expected_version=version)
        self.assertEqual(result['release']['version'], version)

    def cli_arguments(self):
        return [
            '--bundle', str(self.fixture.root), '--evidence', str(self.fixture.index_path),
            '--revision', REVISION, '--version', VERSION,
            '--checksums-sha256', self.fixture.checksums_sha256,
            '--evidence-sha256', self.fixture.index_sha256,
            '--as-of', AS_OF, '--platform', 'linux/amd64',
            '--max-report-age-seconds', '600', '--max-database-age-seconds', '7200',
        ]

    def test_valid_gzip_header_with_corrupt_deflate_body_is_structured_cli_block(self):
        # Valid ten-byte gzip header, then reserved deflate block type 3.
        corrupt = b'\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff\x07' + b'\x00' * 8
        with self.assertRaises(zlib.error):
            with gzip.GzipFile(fileobj=BytesIO(corrupt)) as stream:
                stream.read()
        self.fixture.set_oci_archive(layer_bytes=[corrupt])
        result = subprocess.run([
            sys.executable, str(Path(__file__).parents[1] / 'release_supply_chain_preflight.py'),
            *self.cli_arguments()], capture_output=True, timeout=2,
            env={'PYTHONDONTWRITEBYTECODE': '1'}, check=False)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)['category'], 'UNRESOLVED')
        self.assertIn('malformed compressed OCI layer', json.loads(result.stdout)['detail'])
        self.assertEqual(result.stderr, b'')

    def test_rfc3339_offset_and_nanosecond_grype_bytes_are_accepted_unchanged(self):
        self.fixture.index['images'][0]['capturedAt'] = '2026-10-07T10:00:00.123456789Z'
        self.fixture.grype['descriptor']['timestamp'] = '2026-10-07T12:30:00.123456789+02:30'
        self.fixture.grype['descriptor']['db']['status']['built'] = '2026-10-07T04:00:00-05:00'
        self.fixture.save()
        before = (self.fixture.evidence_root / 'grype.json').read_bytes()
        result = self.fixture.check()
        self.assertEqual(result['status'], 'EVIDENCE_READY')
        self.assertEqual((self.fixture.evidence_root / 'grype.json').read_bytes(), before)
        self.assertEqual(result['images'][0]['reportHashes']['grype'], digest(before))

    def test_grype_nanosecond_mismatch_does_not_round_to_same_capture(self):
        self.fixture.index['images'][0]['capturedAt'] = '2026-10-07T10:00:00.123456788Z'
        self.fixture.grype['descriptor']['timestamp'] = '2026-10-07T10:00:00.123456789Z'
        self.fixture.save()
        self.refusal('STALE')

    def test_nanosecond_age_beyond_exact_boundary_is_stale(self):
        self.refusal('STALE', policy=Policy(
            '2026-10-07T10:10:00.000000001Z', 600, 7200, 'linux/amd64'))

    def test_unknown_local_offset_cannot_establish_capture_time(self):
        self.fixture.grype['descriptor']['timestamp'] = '2026-10-07T10:00:00-00:00'
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_numeric_offset_outside_rfc3339_bound_refuses(self):
        self.fixture.grype['descriptor']['timestamp'] = '2026-10-07T10:00:00+24:00'
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_more_than_nine_fractional_digits_remains_unsupported(self):
        self.fixture.grype['descriptor']['timestamp'] = '2026-10-07T10:00:00.1234567890Z'
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_docker_oci_hybrid_archive_remains_explicitly_unsupported(self):
        self.fixture.set_oci_archive()
        members = [*self.fixture.oci_members, ('manifest.json', b'[]')]
        (self.fixture.root / 'images.tar').write_bytes(archive(members))
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_docker_manifest_list_root_remains_explicitly_unsupported(self):
        self.fixture.set_oci_archive(root_media_type=
            'application/vnd.docker.distribution.manifest.list.v2+json')
        self.refusal('WRONG-SUBJECT')

    def test_containerd_reference_annotation_alone_remains_unsupported(self):
        self.fixture.set_oci_archive(reference_annotation='io.containerd.image.name')
        self.refusal('UNRESOLVED')

    def test_zstd_oci_layer_media_type_is_refused(self):
        self.fixture.set_oci_archive(layer_media_type='application/vnd.oci.image.layer.v1.tar+zstd')
        self.refusal('UNRESOLVED')

    def test_uncompressed_oci_layer_bytes_bind_the_config_and_notices(self):
        self.fixture.set_oci_archive(layer_media_type='application/vnd.oci.image.layer.v1.tar')
        self.assertEqual(self.fixture.check()['images'][0]['noticeCount'], 1)

    def test_config_platform_variant_is_refused(self):
        config = json.loads(self.fixture.config)
        config['variant'] = 'v8'
        self.fixture.config = encode(config)
        self.fixture.set_layers([self.fixture.layer])
        self.refusal('UNRESOLVED')

    def test_descriptor_platform_variant_is_refused(self):
        self.fixture.set_oci_archive(descriptor_platform={
            'os': 'linux', 'architecture': 'amd64', 'variant': 'v8'})
        self.refusal('UNRESOLVED')

    def test_descriptor_config_platform_divergence_is_refused(self):
        self.fixture.set_oci_archive(descriptor_platform={'os': 'linux', 'architecture': 'arm64'})
        self.refusal('WRONG-SUBJECT')

    def test_special_device_layer_member_is_refused(self):
        output = BytesIO()
        with tarfile.open(fileobj=output, mode='w') as stream:
            info = tarfile.TarInfo('dev/synthetic')
            info.type = tarfile.CHRTYPE
            stream.addfile(info)
        self.fixture.set_layers([self.fixture.layer, output.getvalue()])
        self.refusal('UNRESOLVED')

    def test_hardlinked_notice_path_is_not_direct_regular_provenance(self):
        output = BytesIO()
        with tarfile.open(fileobj=output, mode='w') as stream:
            info = tarfile.TarInfo(NOTICE)
            info.type = tarfile.LNKTYPE
            info.linkname = 'other-notice'
            stream.addfile(info)
        self.fixture.set_layers([self.fixture.layer, output.getvalue()])
        self.refusal('UNRESOLVED')

    def test_duplicate_notice_paths_are_refused(self):
        self.fixture.notices['files'].append(dict(self.fixture.notices['files'][0]))
        self.fixture.save()
        self.refusal('UNRESOLVED')

    def test_root_opaque_directory_removes_all_lower_notice_paths(self):
        self.fixture.set_layers([self.fixture.layer, archive([('.wh..wh..opq', b'')])])
        self.refusal('MISSING')

    def test_root_opaque_directory_preserves_same_layer_replacement(self):
        self.fixture.set_layers([self.fixture.layer, archive([
            (NOTICE, self.fixture.notice), ('.wh..wh..opq', b'')])])
        self.assertEqual(self.fixture.check()['images'][0]['noticeCount'], 1)

    def test_depth_eight_oci_leaf_is_admitted(self):
        self.fixture.set_oci_archive(nested_depth=7)
        self.assertEqual(self.fixture.check()['status'], 'EVIDENCE_READY')

    def test_depth_nine_oci_leaf_is_refused(self):
        self.fixture.set_oci_archive(nested_depth=8)
        self.refusal('UNRESOLVED')

    def test_max_images_refuses_a_second_distinct_image(self):
        self.fixture.add_third_party_image()
        self.refusal('UNRESOLVED', limits=replace(Limits(), max_images=1))

    def test_max_layer_members_refuses_an_extra_regular_file(self):
        self.fixture.set_layers([archive([(NOTICE, self.fixture.notice), ('extra', b'x')])])
        self.refusal('UNRESOLVED', limits=replace(Limits(), max_layer_members=1))

    def test_max_packages_refuses_extra_sbom_package(self):
        self.fixture.sbom['artifacts'].append({
            'id': 'package-2', 'name': 'extra', 'version': '1',
            'licenses': [{'spdxExpression': 'MIT'}]})
        self.fixture.save()
        self.refusal('UNRESOLVED', limits=replace(Limits(), max_packages=1))

    def test_total_evidence_bytes_bound_includes_index_and_each_report(self):
        maximum = (self.fixture.index_path.stat().st_size
                   + (self.fixture.evidence_root / 'sbom.json').stat().st_size - 1)
        self.refusal('UNRESOLVED', limits=replace(Limits(), max_total_evidence_bytes=maximum))

    def test_cli_archive_bound_refuses_smaller_than_actual_and_accepts_exact(self):
        size = (self.fixture.root / 'images.tar').stat().st_size
        for maximum, expected_exit, expected_status in ((size - 1, 1, 'BLOCK'),
                                                        (size, 0, 'EVIDENCE_READY')):
            output = StringIO()
            with redirect_stdout(output):
                result = main([*self.cli_arguments(), '--max-archive-bytes', str(maximum)])
            self.assertEqual(result, expected_exit)
            self.assertEqual(json.loads(output.getvalue())['status'], expected_status)

    def test_report_byte_size_is_bounded(self):
        self.fixture.sbom['padding'] = 'x' * 2000
        self.fixture.save()
        self.refusal('UNRESOLVED', limits=replace(Limits(), max_json_bytes=1024))

    def test_explicit_policy_is_required(self):
        self.refusal('UNRESOLVED', policy=Policy(AS_OF, True, 7200, 'linux/amd64'))

    def test_platform_must_match_explicit_policy(self):
        self.refusal('WRONG-SUBJECT', policy=Policy(AS_OF, 600, 7200, 'linux/arm64'))

    def test_cli_returns_structured_block_without_traceback(self):
        arguments = [
            '--bundle', str(self.fixture.root), '--evidence', str(self.fixture.index_path),
            '--revision', REVISION, '--version', VERSION,
            '--checksums-sha256', 'b' * 64,
            '--evidence-sha256', self.fixture.index_sha256,
            '--as-of', AS_OF, '--platform', 'linux/amd64',
            '--max-report-age-seconds', '600', '--max-database-age-seconds', '7200',
        ]
        output = StringIO()
        with redirect_stdout(output):
            result = main(arguments)
        self.assertEqual(result, 1)
        self.assertEqual(json.loads(output.getvalue())['category'], 'WRONG-SUBJECT')


if __name__ == '__main__':
    unittest.main()
