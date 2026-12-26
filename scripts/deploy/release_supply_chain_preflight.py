#!/usr/bin/env python3
"""Check saved release evidence offline; this is not a security verdict."""

import argparse
import gzip
import hashlib
import json
import os
import re
import stat
import sys
import tarfile
import zlib
from dataclasses import dataclass
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path, PurePosixPath


SEALED_FILES = {'manifest.json', 'release.env', 'release_bundle.py',
                'images.tar', 'source.tar.gz'}
OFFLINE_IMAGES = {
    'ch-server': 'CLICKSEC_CLICKHOUSE_IMAGE', 'db': 'CLICKSEC_MONGO_IMAGE',
    'otel-collector': 'CLICKSEC_REFERENCE_GATEWAY_IMAGE',
    'otel-collector-edge': 'CLICKSEC_REFERENCE_EDGE_IMAGE',
    'linux-agent-journald': 'CLICKSEC_JOURNALD_IMAGE', 'rustfs': 'CLICKSEC_RUSTFS_IMAGE',
}
FIRST_PARTY_SERVICES = {'app', 'ch-server', 'clicksec-preview-runner', 'db',
                        'otel-collector', 'otel-collector-edge', 'linux-agent-journald',
                        'reference-mongo-init', 'rustfs'}
REFERENCE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/:+@-]{0,255}\Z')
IDENTITY = re.compile(r'[A-Za-z0-9][A-Za-z0-9._+-]{0,127}\Z')
DIGEST = re.compile(r'sha256:[0-9a-f]{64}\Z')
SHA = re.compile(r'[0-9a-f]{64}\Z')
REVISION = re.compile(r'[0-9a-f]{40}\Z')
INDEX_TYPES = {'application/vnd.oci.image.index.v1+json',
               'application/vnd.docker.distribution.manifest.list.v2+json'}
MANIFEST_TYPES = {'application/vnd.oci.image.manifest.v1+json',
                  'application/vnd.docker.distribution.manifest.v2+json'}
CONFIG_TYPES = {'application/vnd.oci.image.config.v1+json',
                'application/vnd.docker.container.image.v1+json'}
LAYER_TYPES = {'application/vnd.oci.image.layer.v1.tar',
               'application/vnd.oci.image.layer.v1.tar+gzip',
               'application/vnd.docker.image.rootfs.diff.tar',
               'application/vnd.docker.image.rootfs.diff.tar.gzip'}
SEVERITIES = ('Critical', 'High', 'Medium', 'Low', 'Negligible', 'Unknown')
NANOSECONDS_PER_SECOND = 1_000_000_000


class PreflightError(ValueError):
    def __init__(self, category, detail):
        self.category = category
        super().__init__(f'{category}: {detail}')


def fail(category, detail):
    raise PreflightError(category, detail)


@dataclass(frozen=True)
class Limits:
    max_archive_bytes: int = 64 * 1024 * 1024
    max_json_bytes: int = 8 * 1024 * 1024
    max_layer_bytes: int = 32 * 1024 * 1024
    max_total_layer_bytes: int = 64 * 1024 * 1024
    max_members: int = 4096
    max_layer_members: int = 50000
    max_images: int = 128
    max_packages: int = 50000
    max_total_evidence_bytes: int = 64 * 1024 * 1024


@dataclass(frozen=True)
class Policy:
    as_of: str
    max_report_age_seconds: int
    max_database_age_seconds: int
    platform: str


def sha(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def string(value, name):
    if not isinstance(value, str) or not value or len(value) > 4096:
        fail('UNRESOLVED', f'invalid {name}')
    return value


def digest(value, name):
    if not isinstance(value, str) or not DIGEST.fullmatch(value):
        fail('UNRESOLVED', f'invalid {name} digest')
    return value


def object_value(value, name):
    if not isinstance(value, dict):
        fail('UNRESOLVED', f'{name} must be an object')
    return value


def array(value, name, maximum, *, empty=False):
    if not isinstance(value, list) or len(value) > maximum or (not empty and not value):
        fail('UNRESOLVED', f'invalid {name} array')
    return value


def canonical_path(value, *, layer=False):
    string(value, 'path')
    if layer:
        while value.startswith('./'):
            value = value[2:]
    if ('\\' in value or '\x00' in value or value.startswith('/')
            or any(part in ('', '.', '..') for part in value.split('/'))):
        fail('UNRESOLVED', 'unsafe path')
    return value


def read_file(root, name, maximum):
    """Walk beneath an explicit trusted root without following child symlinks."""
    name = canonical_path(name)
    descriptors = []
    try:
        directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        descriptors.append(directory)
        parts = name.split('/')
        for component in parts[:-1]:
            directory = os.open(component, os.O_RDONLY | os.O_DIRECTORY
                                | os.O_NOFOLLOW, dir_fd=directory)
            descriptors.append(directory)
        descriptor = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                             dir_fd=directory)
        with os.fdopen(descriptor, 'rb') as stream:
            metadata = os.fstat(stream.fileno())
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > maximum:
                fail('UNRESOLVED', f'file type/size bound: {name}')
            data = stream.read(maximum + 1)
            if len(data) > maximum or len(data) != metadata.st_size:
                fail('UNRESOLVED', f'file changed or exceeded bound: {name}')
            return data
    except FileNotFoundError:
        fail('MISSING', f'file absent: {name}')
    except OSError:
        fail('UNRESOLVED', f'unsafe or unreadable file: {name}')
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def parse_json(data, name):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                fail('UNRESOLVED', f'duplicate JSON key: {name}')
            result[key] = value
        return result

    def constant(_value):
        fail('UNRESOLVED', f'nonfinite JSON number: {name}')

    def depth(value, level=0):
        if level > 40:
            fail('UNRESOLVED', f'JSON depth bound: {name}')
        if isinstance(value, dict):
            for item in value.values():
                depth(item, level + 1)
        elif isinstance(value, list):
            for item in value:
                depth(item, level + 1)

    try:
        value = json.loads(data.decode('utf-8'), object_pairs_hook=pairs,
                           parse_constant=constant)
        depth(value)
        return value
    except (UnicodeError, json.JSONDecodeError, RecursionError, OverflowError):
        fail('UNRESOLVED', f'malformed JSON: {name}')


def timestamp(value, name):
    match = re.fullmatch(
        r'(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?'
        r'(Z|[+-]\d{2}:\d{2})', value) if isinstance(value, str) else None
    if not match or match[3] == '-00:00':
        fail('UNRESOLVED', f'invalid or unsupported RFC3339 timestamp: {name}')
    offset = '+00:00' if match[3] == 'Z' else match[3]
    if int(offset[1:3]) > 23 or int(offset[4:6]) > 59:
        fail('UNRESOLVED', f'invalid RFC3339 offset: {name}')
    try:
        delta = (datetime.fromisoformat(match[1] + offset)
                 - datetime(1970, 1, 1, tzinfo=timezone.utc))
        # Integer nanoseconds retain exact equality and age boundaries; report
        # bytes are never rewritten, and no datetime microsecond rounding occurs.
        return ((delta.days * 86400 + delta.seconds) * NANOSECONDS_PER_SECOND
                + int((match[2] or '').ljust(9, '0')))
    except (ValueError, OverflowError):
        fail('UNRESOLVED', f'invalid RFC3339 timestamp: {name}')


def validate_policy(policy, limits):
    if not isinstance(policy, Policy) or not isinstance(limits, Limits):
        fail('UNRESOLVED', 'explicit policy and limits required')
    for value in (policy.max_report_age_seconds, policy.max_database_age_seconds,
                  *vars(limits).values()):
        if type(value) is not int or value <= 0:
            fail('UNRESOLVED', 'positive integer policy/bounds required')
    if not isinstance(policy.platform, str) or not re.fullmatch(
            r'[a-z0-9]+/[a-z0-9]+', policy.platform):
        fail('UNRESOLVED', 'explicit os/architecture platform required')
    return timestamp(policy.as_of, 'as_of')


def tar_members(data, maximum, *, layer=False):
    members = {}
    try:
        stream = tarfile.open(fileobj=BytesIO(data), mode='r:')
        with stream:
            for info in stream:
                if len(members) >= maximum:
                    fail('UNRESOLVED', 'archive member count bound')
                if layer and info.isdir() and info.name.rstrip('/') in ('.', './'):
                    continue
                name = canonical_path(info.name.rstrip('/') if info.isdir()
                                      else info.name, layer=layer)
                if name in members:
                    fail('UNRESOLVED', 'duplicate archive member')
                if info.size < 0 or info.size > len(data):
                    fail('UNRESOLVED', 'archive member size bound')
                if info.isfile():
                    file = stream.extractfile(info)
                    if file is None:
                        fail('UNRESOLVED', 'unreadable archive member')
                    content = file.read(info.size + 1)
                    if len(content) != info.size:
                        fail('UNRESOLVED', 'truncated archive member')
                    members[name] = ('file', content)
                elif info.isdir():
                    members[name] = ('directory', None)
                elif layer and (info.issym() or info.islnk()):
                    members[name] = ('link', None)
                else:
                    fail('UNRESOLVED', 'unsupported archive member type')
        return members
    except (tarfile.TarError, EOFError, OSError):
        fail('UNRESOLVED', 'malformed tar archive')


def member_bytes(members, name, maximum):
    name = canonical_path(name)
    if name not in members:
        fail('MISSING', f'archive member absent: {name}')
    kind, data = members[name]
    if kind != 'file' or len(data) > maximum:
        fail('UNRESOLVED', f'archive metadata bound/type: {name}')
    return data


def final_files(layers, limits):
    """Hash final regular paths, applying whiteouts before each layer's writes."""
    files = {}
    for data in layers:
        entries = tar_members(data, limits.max_layer_members, layer=True)
        lower = set(files)
        for path, (kind, content) in entries.items():
            parent, _, name = path.rpartition('/')
            if name.startswith('.wh.'):
                if kind != 'file' or content != b'':
                    fail('UNRESOLVED', 'unsupported whiteout type')
                if name == '.wh..wh..opq':
                    targets = [item for item in lower
                               if item.startswith(parent + '/') or not parent]
                else:
                    target = (parent + '/' if parent else '') + name[4:]
                    canonical_path(target)
                    targets = [item for item in lower
                               if item == target or item.startswith(target + '/')]
                for item in targets:
                    files.pop(item, None)
        for path, (kind, content) in entries.items():
            if path.rsplit('/', 1)[-1].startswith('.wh.'):
                continue
            if kind != 'directory' or files.get(path, ('directory',))[0] != 'directory':
                for item in list(files):
                    if item.startswith(path + '/'):
                        del files[item]
            files[path] = (kind, sha(content) if kind == 'file' else None)
    return files


def make_record(config_bytes, layers, identities, tags, limits):
    config = object_value(parse_json(config_bytes, 'image config'), 'image config')
    rootfs = object_value(config.get('rootfs'), 'rootfs')
    if rootfs.get('type') != 'layers' or rootfs.get('diff_ids') != [sha(x) for x in layers]:
        fail('WRONG-SUBJECT', 'config rootfs does not bind actual layer bytes')
    if len(layers) == 0:
        fail('UNRESOLVED', 'empty image layers cannot establish notices')
    platform = string(config.get('os'), 'os') + '/' + string(
        config.get('architecture'), 'architecture')
    if config.get('variant'):
        fail('UNRESOLVED', 'platform variants are unsupported')
    labels = object_value(config.get('config'), 'config').get('Labels')
    labels = {} if labels is None else object_value(labels, 'config labels')
    return {'configDigest': sha(config_bytes), 'identities': identities | {sha(config_bytes)},
            'manifestIdentities': identities,
            'platform': platform, 'labels': labels, 'tags': set(tags),
            'files': final_files(layers, limits)}


def read_oci(members, limits):
    layout = object_value(parse_json(member_bytes(members, 'oci-layout',
                                                  limits.max_json_bytes), 'OCI layout'),
                          'OCI layout')
    if layout.get('imageLayoutVersion') != '1.0.0':
        fail('UNRESOLVED', 'unsupported OCI layout version')
    root = member_bytes(members, 'index.json', limits.max_json_bytes)
    records, active = [], set()
    expanded_bytes = 0

    def blob(descriptor, types, maximum):
        descriptor = object_value(descriptor, 'OCI descriptor')
        if descriptor.get('mediaType') not in types:
            fail('UNRESOLVED', 'unsupported OCI media type')
        identity = digest(descriptor.get('digest'), 'OCI descriptor')
        data = member_bytes(members, 'blobs/sha256/' + identity[7:], maximum)
        if (sha(data) != identity or type(descriptor.get('size')) is not int
                or descriptor['size'] != len(data)):
            fail('WRONG-SUBJECT', 'OCI descriptor does not bind actual blob bytes')
        return data

    def visit(data, media_type, ancestors, tags, platforms, depth):
        nonlocal expanded_bytes
        identity = sha(data)
        if depth > 8 or identity in active:
            fail('UNRESOLVED', 'OCI graph cycle/depth bound')
        active.add(identity)
        document = object_value(parse_json(data, 'OCI graph'), 'OCI graph')
        if type(document.get('schemaVersion')) is not int or document['schemaVersion'] != 2:
            fail('UNRESOLVED', 'unsupported OCI graph version')
        if 'mediaType' in document and document['mediaType'] != media_type:
            fail('WRONG-SUBJECT', 'OCI document/descriptor media type differs')
        if media_type in INDEX_TYPES:
            for descriptor in array(document.get('manifests'), 'OCI index entries',
                                    limits.max_images):
                descriptor = object_value(descriptor, 'OCI index descriptor')
                child = blob(descriptor, INDEX_TYPES | MANIFEST_TYPES,
                             limits.max_json_bytes)
                annotations = object_value(descriptor.get('annotations', {}),
                                           'OCI annotations')
                child_tags = set(tags)
                if 'org.opencontainers.image.ref.name' in annotations:
                    child_tags.add(string(annotations['org.opencontainers.image.ref.name'],
                                          'OCI ref name'))
                child_platforms = list(platforms)
                if 'platform' in descriptor:
                    platform = object_value(descriptor['platform'], 'OCI platform')
                    if platform.get('variant'):
                        fail('UNRESOLVED', 'OCI platform variants are unsupported')
                    child_platforms.append(string(platform.get('os'), 'OCI os') + '/'
                                           + string(platform.get('architecture'), 'OCI architecture'))
                visit(child, descriptor['mediaType'], ancestors | {identity},
                      child_tags, child_platforms, depth + 1)
        else:
            config = blob(document.get('config'), CONFIG_TYPES, limits.max_json_bytes)
            layers = []
            for descriptor in array(document.get('layers'), 'OCI layers', limits.max_members):
                compressed = blob(descriptor, LAYER_TYPES, limits.max_layer_bytes)
                remaining = limits.max_total_layer_bytes - expanded_bytes
                if descriptor['mediaType'].endswith(('+gzip', '.gzip')):
                    try:
                        with gzip.GzipFile(fileobj=BytesIO(compressed)) as stream:
                            data_layer = stream.read(min(limits.max_layer_bytes, remaining) + 1)
                    except (OSError, EOFError, zlib.error):
                        fail('UNRESOLVED', 'malformed compressed OCI layer')
                else:
                    data_layer = compressed
                if len(data_layer) > limits.max_layer_bytes or len(data_layer) > remaining:
                    fail('UNRESOLVED', 'expanded OCI per-layer/aggregate byte bound')
                expanded_bytes += len(data_layer)
                layers.append(data_layer)
            record = make_record(config, layers, ancestors | {identity}, tags, limits)
            if any(platform != record['platform'] for platform in platforms):
                fail('WRONG-SUBJECT', 'OCI descriptor/config platform differs')
            records.append(record)
            if len(records) > limits.max_images:
                fail('UNRESOLVED', 'OCI image count bound')
        active.remove(identity)

    visit(root, 'application/vnd.oci.image.index.v1+json', set(), set(), [], 0)
    return records


def read_archive(data, limits):
    members = tar_members(data, limits.max_members)
    if 'oci-layout' in members:
        if 'manifest.json' in members:
            fail('UNRESOLVED', 'ambiguous Docker/OCI hybrid archive')
        return read_oci(members, limits)
    manifests = array(parse_json(member_bytes(members, 'manifest.json',
                                             limits.max_json_bytes), 'Docker manifest'),
                      'Docker manifests', limits.max_images)
    records = []
    expanded_bytes = 0
    for item in manifests:
        item = object_value(item, 'Docker manifest item')
        config = member_bytes(members, item.get('Config'), limits.max_json_bytes)
        layer_names = array(item.get('Layers'), 'Docker layers', limits.max_members)
        for name in layer_names:
            canonical_path(name)
        if len(set(layer_names)) != len(layer_names):
            fail('UNRESOLVED', 'duplicate Docker layer')
        layers = []
        for name in layer_names:
            layer = member_bytes(members, name, limits.max_layer_bytes)
            if len(layer) > limits.max_total_layer_bytes - expanded_bytes:
                fail('UNRESOLVED', 'Docker aggregate layer byte bound')
            expanded_bytes += len(layer)
            layers.append(layer)
        tags = array(item.get('RepoTags'), 'Docker tags', limits.max_images)
        for tag in tags:
            string(tag, 'Docker tag')
        records.append(make_record(config, layers, set(), tags, limits))
    return records


def load_reference(reference):
    if not isinstance(reference, str) or not REFERENCE.fullmatch(reference):
        fail('UNRESOLVED', 'invalid release image reference')
    # A bare image ID restores under the producer's image-ID-specific tag
    # (release_bundle._load_reference).
    if DIGEST.fullmatch(reference):
        return 'clicksec-offline/image:sha256-' + reference[7:]
    if '@' not in reference:
        return reference
    if reference.count('@') != 1:
        fail('UNRESOLVED', 'invalid digest-pinned release reference')
    repository, identity = reference.split('@')
    digest(identity, 'release reference')
    if repository.rfind(':') > repository.rfind('/'):
        repository = repository[:repository.rfind(':')]
    return repository + ':clicksec-offline-' + identity[7:]


def canonical_pinned_reference(reference):
    if (not isinstance(reference, str) or len(reference) > 255
            or reference.count('@') != 1 or '://' in reference or '//' in reference):
        return False
    repository, identity = reference.split('@')
    if not DIGEST.fullmatch(identity) or repository != repository.lower():
        return False
    components = repository.split('/')
    if len(components) < 2 or any(not component for component in components):
        return False
    host, separator, port = components[0].rpartition(':')
    if not separator:
        host = components[0]
    elif not port.isdigit() or not 1 <= int(port) <= 65535:
        return False
    if any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?', label)
           for label in host.split('.')):
        return False
    return all(re.fullmatch(r'[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*', component)
               for component in components[1:])


def check_environment(data, services, inventory):
    expected = {}
    for service, variable in OFFLINE_IMAGES.items():
        reference = services.get(service)
        if reference is None:
            fail('MISSING', 'required offline service mapping absent')
        if service == 'linux-agent-journald' and not canonical_pinned_reference(reference):
            fail('UNRESOLVED', 'journald service requires one canonical digest reference')
        restored = load_reference(reference)
        matches = [image for image in inventory
                   if reference in image['references'] and restored in image['loadReferences']]
        if len(matches) != 1:
            fail('UNRESOLVED', 'offline service/load-reference mapping is ambiguous')
        expected[variable] = restored
    actual = {}
    try:
        for line in data.decode('utf-8').splitlines():
            name, separator, reference = line.partition('=')
            if separator != '=' or name in actual:
                fail('UNRESOLVED', 'malformed/duplicate release environment variable')
            if not REFERENCE.fullmatch(reference) or '@' in reference:
                fail('UNRESOLVED', 'invalid release environment load reference')
            actual[name] = reference
    except UnicodeError:
        fail('UNRESOLVED', 'release environment is not UTF-8')
    if actual != expected:
        fail('WRONG-SUBJECT', 'release environment differs from expected service mappings')


def check_subject(document, record, revision, version):
    subject = object_value(document.get('subject'), 'evidence subject')
    if (subject.get('configDigest') != record['configDigest']
            or subject.get('platform') != record['platform']):
        fail('WRONG-SUBJECT', 'evidence config/platform differs from archive')
    if subject.get('revision') != revision or subject.get('version') != version:
        fail('STALE', 'evidence release identity differs')
    if 'manifestDigest' in subject:
        if digest(subject['manifestDigest'], 'subject manifest') not in record['manifestIdentities']:
            fail('UNRESOLVED', 'evidence manifest is not resolvable from archive')


def check_report_subject(report, record, *, grype=False):
    source = object_value(report.get('source'), 'scanner source')
    if source.get('type') != 'image':
        fail('WRONG-SUBJECT', 'scanner did not scan an image')
    target = object_value(source.get('target' if grype else 'metadata'), 'scanner target')
    if target.get('imageID') != record['configDigest']:
        fail('WRONG-SUBJECT', 'scanner config digest differs from archive')
    if 'manifestDigest' in target:
        if digest(target['manifestDigest'], 'scanner manifest') not in record['manifestIdentities']:
            fail('UNRESOLVED', 'scanner manifest digest is not resolvable from archive')


def scanner_version(report, name):
    descriptor = object_value(report.get('descriptor'), 'scanner descriptor')
    version = string(descriptor.get('version'), 'scanner version')
    if descriptor.get('name') != name or version.lower() in ('[not provided]', 'unknown'):
        fail('UNRESOLVED', 'scanner identity/version is unavailable')
    return descriptor


def verify_notices(notices, licenses, sbom, record, limits):
    if (type(notices.get('schemaVersion')) is not int or notices['schemaVersion'] != 1
            or type(licenses.get('schemaVersion')) is not int or licenses['schemaVersion'] != 1):
        fail('UNRESOLVED', 'unsupported license/notice schema')
    rows = array(notices.get('files'), 'notices', limits.max_packages)
    notice_paths = set()
    for row in rows:
        row = object_value(row, 'notice')
        path = canonical_path(row.get('path'))
        if path in notice_paths:
            fail('UNRESOLVED', 'duplicate notice path')
        notice_paths.add(path)
        actual = record['files'].get(path)
        if actual is None:
            fail('MISSING', 'notice absent from final image')
        if actual[0] != 'file' or any(
                record['files'].get(str(parent), ('directory',))[0] != 'directory'
                for parent in PurePosixPath(path).parents if str(parent) != '.'):
            fail('UNRESOLVED', 'notice is not a direct regular image file')
        if actual[1] != digest(row.get('sha256'), 'notice'):
            fail('WRONG-SUBJECT', 'notice differs from final image bytes')
    artifacts = array(sbom.get('artifacts'), 'SBOM packages', limits.max_packages)
    packages = array(licenses.get('packages'), 'license packages', limits.max_packages)
    expected = {}
    for artifact in artifacts:
        artifact = object_value(artifact, 'SBOM package')
        identity = string(artifact.get('id'), 'artifact id')
        if identity in expected:
            fail('UNRESOLVED', 'duplicate SBOM artifact id')
        values = array(artifact.get('licenses'), 'SBOM package licenses', 128)
        expressions = []
        for license_value in values:
            license_value = object_value(license_value, 'SBOM license')
            expression = string(license_value.get('spdxExpression')
                                or license_value.get('value'), 'license expression')
            if expression.upper() in ('NOASSERTION', 'NONE', 'UNKNOWN'):
                fail('UNRESOLVED', 'unresolved package license')
            expressions.append(expression)
        expected[identity] = (string(artifact.get('name'), 'package name'),
                              string(artifact.get('version'), 'package version'),
                              sorted(set(expressions)))
    covered = set()
    for row in packages:
        row = object_value(row, 'license package')
        identity = string(row.get('artifactId'), 'licensed artifact id')
        values = array(row.get('licenses'), 'package licenses', 128)
        if any(not isinstance(value, str) for value in values):
            fail('UNRESOLVED', 'invalid package license expression')
        if identity in covered or expected.get(identity) != (
                row.get('name'), row.get('version'), sorted(set(values))):
            fail('WRONG-SUBJECT', 'license evidence differs from SBOM packages')
        covered.add(identity)
        paths = array(row.get('noticePaths'), 'package notice paths', 128)
        if any(canonical_path(path) not in notice_paths for path in paths):
            fail('MISSING', 'package notice provenance absent')
    if covered != set(expected):
        fail('MISSING', 'license evidence does not cover every SBOM package')
    return len(covered), len(notice_paths)


def preflight(bundle, evidence, *, expected_revision, expected_version,
              expected_checksums_sha256, expected_evidence_sha256, policy,
              limits=Limits()):
    as_of = validate_policy(policy, limits)
    if (not isinstance(expected_revision, str) or not REVISION.fullmatch(expected_revision)
            or not isinstance(expected_version, str)
            or not IDENTITY.fullmatch(expected_version)):
        fail('UNRESOLVED', 'explicit full revision/version required')
    for value in (expected_checksums_sha256, expected_evidence_sha256):
        if not isinstance(value, str) or not SHA.fullmatch(value):
            fail('UNRESOLVED', 'external checksum/evidence SHA256 pins required')
    bundle, evidence = Path(bundle), Path(evidence)
    checksums = read_file(bundle, 'SHA256SUMS', limits.max_json_bytes)
    if sha(checksums) != 'sha256:' + expected_checksums_sha256:
        fail('WRONG-SUBJECT', 'external bundle checksum pin differs')
    sealed = {}
    try:
        for line in checksums.decode('ascii').splitlines():
            match = re.fullmatch(r'([0-9a-f]{64})  ([A-Za-z0-9_.-]+)', line)
            if not match or match[2] in sealed:
                fail('UNRESOLVED', 'malformed/duplicate bundle checksums')
            sealed[match[2]] = 'sha256:' + match[1]
    except UnicodeError:
        fail('UNRESOLVED', 'malformed bundle checksums')
    if set(sealed) != SEALED_FILES:
        fail('MISSING', 'complete sealed bundle files required')
    captured = {}
    for name in sorted(sealed):
        maximum = limits.max_archive_bytes if name in ('images.tar', 'source.tar.gz') \
            else limits.max_json_bytes
        data = read_file(bundle, name, maximum)
        if sha(data) != sealed[name]:
            fail('WRONG-SUBJECT', f'sealed artifact checksum differs: {name}')
        if name in ('manifest.json', 'images.tar', 'release.env'):
            captured[name] = data
    manifest = object_value(parse_json(captured['manifest.json'], 'release manifest'),
                            'release manifest')
    index_bytes = read_file(evidence.parent, evidence.name, limits.max_json_bytes)
    if sha(index_bytes) != 'sha256:' + expected_evidence_sha256:
        fail('WRONG-SUBJECT', 'external evidence index pin differs')
    index = object_value(parse_json(index_bytes, 'evidence index'), 'evidence index')
    if (type(manifest.get('version')) is not int or manifest['version'] != 1
            or type(index.get('schemaVersion')) is not int or index['schemaVersion'] != 1):
        fail('UNRESOLVED', 'unsupported manifest/evidence index schema')
    release = {'revision': expected_revision, 'version': expected_version}
    if manifest.get('release') != release or index.get('release') != release:
        fail('STALE', 'release/evidence revision or version differs')
    archive = object_value(manifest.get('archive'), 'release archive')
    if archive.get('name') != 'images.tar' or 'sha256:' + str(archive.get('sha256')) != sealed['images.tar']:
        fail('WRONG-SUBJECT', 'manifest archive binding differs')
    for kind, name in (('environment', 'release.env'), ('loader', 'release_bundle.py')):
        if kind not in manifest:
            fail('MISSING', f'manifest {kind} binding absent')
        pointer = object_value(manifest[kind], f'manifest {kind}')
        if pointer.get('name') != name or 'sha256:' + str(pointer.get('sha256')) != sealed[name]:
            fail('WRONG-SUBJECT', f'manifest {kind} binding differs from sealed file')
    records = read_archive(captured['images.tar'], limits)
    inventory = array(manifest.get('images'), 'release images', limits.max_images)
    evidence_rows = array(index.get('images'), 'image evidence', limits.max_images)
    by_id = {}
    for row in evidence_rows:
        row = object_value(row, 'image evidence')
        identity = digest(row.get('imageId'), 'evidence image')
        if identity in by_id:
            fail('UNRESOLVED', 'duplicate image evidence')
        by_id[identity] = row
    services = object_value(manifest.get('services'), 'release services')
    if not services or len(services) > limits.max_images * 8:
        fail('UNRESOLVED', 'expected service mappings required')
    for service, reference in services.items():
        string(service, 'service name')
        string(reference, 'service reference')
    references, seen, selected, results = {}, set(), set(), []
    total_evidence_bytes = len(index_bytes)
    for image in inventory:
        image = object_value(image, 'release image')
        identity = digest(image.get('id'), 'release image')
        if identity in seen:
            fail('UNRESOLVED', 'duplicate release image')
        seen.add(identity)
        if identity not in by_id:
            fail('MISSING', 'expected image evidence absent')
        row = by_id[identity]
        if row.get('platform') != policy.platform:
            fail('WRONG-SUBJECT', 'image evidence does not match explicit platform')
        matches = [(position, record) for position, record in enumerate(records)
                   if identity in record['identities'] and record['platform'] == policy.platform]
        if len(matches) != 1:
            fail('UNRESOLVED', 'image identity does not resolve to one archive graph')
        position, record = matches[0]
        if position in selected:
            fail('UNRESOLVED', 'multiple inventory identities alias one archived image')
        selected.add(position)
        labels = object_value(image.get('releaseLabels'), 'inventory labels')
        tags = array(image.get('loadReferences'), 'load references', limits.max_images)
        if any(tag not in record['tags'] for tag in tags):
            fail('UNRESOLVED', 'load reference is not bound by archive graph')
        refs = array(image.get('references'), 'image references', limits.max_images)
        for reference in refs + array(image.get('repoDigests'), 'repo digests',
                                      limits.max_images, empty=True):
            string(reference, 'image reference')
            if '@' in reference:
                if digest(reference.rsplit('@', 1)[1], 'reference') not in record['identities']:
                    fail('WRONG-SUBJECT', 'digest reference differs from archive graph')
            elif reference not in record['tags']:
                fail('UNRESOLVED', 'mutable reference lacks archive association')
            if reference in references and references[reference] != identity:
                fail('UNRESOLVED', 'ambiguous service/image reference')
            references[reference] = identity
        if any(references.get(services.get(service)) == identity
               for service in FIRST_PARTY_SERVICES):
            if (record['labels'].get('org.opencontainers.image.revision') != expected_revision
                    or record['labels'].get('org.opencontainers.image.version') != expected_version
                    or labels.get('revision') != expected_revision
                    or labels.get('version') != expected_version):
                fail('STALE', 'first-party image config or inventory release labels differ')
            source = os.environ.get('CLICKSEC_SOURCE_URL', '').strip()
            if not source:
                fail('MISSING', 'CLICKSEC_SOURCE_URL is not set; set it to the address where people '
                                'find the source of this release (AGPL)')
            if (record['labels'].get('org.opencontainers.image.source') != source
                    or labels.get('source') != source):
                fail('WRONG-SUBJECT', 'first-party image source label differs')
        captured_at = timestamp(row.get('capturedAt'), 'capturedAt')
        age = as_of - captured_at
        if age < 0 or age > policy.max_report_age_seconds * NANOSECONDS_PER_SECOND:
            fail('STALE', 'report capture is outside explicit age policy')
        reports, report_hashes = {}, {}
        for kind in ('sbom', 'grype', 'licenses', 'notices'):
            if kind not in row:
                fail('MISSING', f'{kind} evidence pointer absent')
            pointer = object_value(row.get(kind), f'{kind} pointer')
            data = read_file(evidence.parent, pointer.get('path'), limits.max_json_bytes)
            total_evidence_bytes += len(data)
            if total_evidence_bytes > limits.max_total_evidence_bytes:
                fail('UNRESOLVED', 'total evidence byte bound')
            actual_hash = sha(data)
            if actual_hash != digest(pointer.get('sha256'), f'{kind} report'):
                fail('WRONG-SUBJECT', f'{kind} report bytes differ')
            reports[kind] = object_value(parse_json(data, kind), kind)
            report_hashes[kind] = actual_hash
        for kind in ('licenses', 'notices'):
            check_subject(reports[kind], record, expected_revision, expected_version)
        check_report_subject(reports['sbom'], record)
        check_report_subject(reports['grype'], record, grype=True)
        syft_descriptor = scanner_version(reports['sbom'], 'syft')
        grype_descriptor = scanner_version(reports['grype'], 'grype')
        if timestamp(grype_descriptor.get('timestamp'), 'Grype timestamp') != captured_at:
            fail('STALE', 'Grype timestamp differs from captured evidence')
        database = object_value(object_value(grype_descriptor.get('db'), 'Grype database')
                                .get('status'), 'Grype database status')
        database_time = timestamp(database.get('built'), 'database built')
        database_age = as_of - database_time
        if (database_time > captured_at
                or database_age > policy.max_database_age_seconds * NANOSECONDS_PER_SECOND
                or database.get('valid') is not True):
            fail('STALE', 'database is outside explicit freshness policy')
        string(database.get('schemaVersion'), 'database schema version')
        findings = array(reports['grype'].get('matches'), 'Grype matches',
                         limits.max_packages, empty=True)
        counts = dict.fromkeys(SEVERITIES, 0)
        for finding in findings:
            vulnerability = object_value(object_value(finding, 'match').get('vulnerability'),
                                         'vulnerability')
            string(vulnerability.get('id'), 'vulnerability id')
            severity = vulnerability.get('severity')
            if severity not in counts:
                fail('UNRESOLVED', 'unknown/missing vulnerability severity')
            counts[severity] += 1
        package_count, notice_count = verify_notices(
            reports['notices'], reports['licenses'], reports['sbom'], record, limits)
        results.append({'imageId': identity, 'configDigest': record['configDigest'],
                        'platform': record['platform'], 'reportHashes': report_hashes,
                        'packageCount': package_count, 'noticeCount': notice_count,
                        'vulnerabilityCounts': counts,
                        'scanners': {'syft': syft_descriptor['version'],
                                     'grype': grype_descriptor['version']}})
    if set(by_id) != seen or selected != set(range(len(records))):
        fail('UNRESOLVED', 'unaccounted image evidence or archived image')
    used = set()
    for service, reference in services.items():
        string(service, 'service name')
        if not isinstance(reference, str) or reference not in references:
            fail('MISSING', 'service does not resolve to an admitted image')
        used.add(references[reference])
    if used != seen:
        fail('UNRESOLVED', 'inventory contains images without an expected service')
    check_environment(captured['release.env'], services, inventory)
    return {'schemaVersion': 1, 'status': 'EVIDENCE_READY',
            'scope': 'Saved-file consistency only; no security, license approval or P1/P8 acceptance.',
            'release': release, 'policy': vars(policy), 'limits': vars(limits),
            'serviceCount': len(services),
            'checksumsSha256': 'sha256:' + expected_checksums_sha256,
            'evidenceIndexSha256': 'sha256:' + expected_evidence_sha256,
            'artifactHashes': sealed, 'images': results}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path, required=True)
    parser.add_argument('--evidence', type=Path, required=True)
    parser.add_argument('--revision', required=True)
    parser.add_argument('--version', required=True)
    parser.add_argument('--checksums-sha256', required=True)
    parser.add_argument('--evidence-sha256', required=True)
    parser.add_argument('--as-of', required=True)
    parser.add_argument('--platform', required=True)
    parser.add_argument('--max-report-age-seconds', type=int, required=True)
    parser.add_argument('--max-database-age-seconds', type=int, required=True)
    parser.add_argument('--max-archive-bytes', type=int, default=Limits().max_archive_bytes)
    arguments = parser.parse_args(argv)
    try:
        result = preflight(
            arguments.bundle, arguments.evidence,
            expected_revision=arguments.revision, expected_version=arguments.version,
            expected_checksums_sha256=arguments.checksums_sha256,
            expected_evidence_sha256=arguments.evidence_sha256,
            policy=Policy(arguments.as_of, arguments.max_report_age_seconds,
                          arguments.max_database_age_seconds, arguments.platform),
            limits=Limits(max_archive_bytes=arguments.max_archive_bytes))
    except PreflightError as error:
        print(json.dumps({'status': 'BLOCK', 'category': error.category,
                          'detail': str(error)}))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
