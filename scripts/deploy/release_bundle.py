#!/usr/bin/env python3
"""Create, validate, and load an exact ClickSec release image bundle."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import uuid


LABELS = {
    'source': 'org.opencontainers.image.source',
    'revision': 'org.opencontainers.image.revision',
    'version': 'org.opencontainers.image.version',
}
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}\Z')
IDENTITY = re.compile(r'[A-Za-z0-9][A-Za-z0-9._+-]{0,127}\Z')
REFERENCE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/:+@-]{0,255}\Z')
OFFLINE_IMAGES = {
    'ch-server': 'CLICKSEC_CLICKHOUSE_IMAGE',
    'db': 'CLICKSEC_MONGO_IMAGE',
    'otel-collector': 'CLICKSEC_REFERENCE_GATEWAY_IMAGE',
    'otel-collector-edge': 'CLICKSEC_REFERENCE_EDGE_IMAGE',
    'linux-agent-journald': 'CLICKSEC_JOURNALD_IMAGE',
    'rustfs': 'CLICKSEC_RUSTFS_IMAGE',
}
SINGLE_NODE_IMAGES = {
    'app': 'CLICKSEC_APP_IMAGE',
    'ch-server': 'CLICKSEC_CLICKHOUSE_IMAGE',
    'db': 'CLICKSEC_MONGO_IMAGE',
    'otel-collector': 'CLICKSEC_REFERENCE_GATEWAY_IMAGE',
    'otel-collector-edge': 'CLICKSEC_REFERENCE_EDGE_IMAGE',
}
SINGLE_NODE_SERVICES = set(SINGLE_NODE_IMAGES) | {'reference-mongo-init'}
SINGLE_NODE_FILES = ('compose.json', 'single_node_install.py', 'source-manifest.json',
                     'build-provenance.json', 'dependency-inventory.json',
                     'LICENSE', 'NOTICE.md', 'INSTALL.md')
SINGLE_NODE_ASSETS = ('assets/config.xml', 'assets/users.xml',
                      'assets/edge.config.yaml', 'assets/init-mongo.sh')


def sealed_file_names(profile):
    return SEALED_FILES + (SINGLE_NODE_FILES + SINGLE_NODE_ASSETS
                           if profile == 'single-node' else ())


def image_environment(profile):
    if profile == 'reference':
        return OFFLINE_IMAGES
    if profile == 'single-node':
        return SINGLE_NODE_IMAGES
    raise ValueError('unsupported release profile')
FIRST_PARTY_SERVICES = {
    'app',
    'ch-server',
    'clicksec-preview-runner',
    'db',
    'otel-collector',
    'otel-collector-edge',
    'linux-agent-journald',
    'reference-mongo-init',
    'rustfs',
}
SEALED_FILES = (
    'manifest.json',
    'release.env',
    'release_bundle.py',
    'images.tar',
    'source.tar.gz',
)


def is_canonical_digest_reference(reference):
    """Return whether reference is one canonical lower-case repo@sha256 value."""
    if not isinstance(reference, str) or len(reference) > 255:
        return False
    if reference.count('@') != 1 or '://' in reference or '//' in reference:
        return False
    repository, digest = reference.split('@', 1)
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', digest):
        return False
    if repository != repository.lower() or repository.endswith('/'):
        return False
    components = repository.split('/')
    if len(components) < 2 or any(not component for component in components):
        return False
    registry = components[0]
    host, separator, port = registry.rpartition(':')
    if not separator:
        host = registry
    elif not port.isdigit() or not 1 <= int(port) <= 65535:
        return False
    hostname_label = re.compile(r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\Z')
    if not all(
        hostname_label.fullmatch(label) for label in host.split('.')
    ):
        return False
    name_component = re.compile(
        r'[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*\Z',
    )
    return all(name_component.fullmatch(component) for component in components[1:])


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def source_address():
    """The address that the images of this release must name as their source."""
    address = os.environ.get('CLICKSEC_SOURCE_URL', '').strip()
    if not address:
        raise ValueError(
            'CLICKSEC_SOURCE_URL is not set. Set it to the address where people find the source of '
            'this release: a release must name its source (AGPL), and every image is checked for it')
    return address


def _validate_identity(version, revision):
    if not IDENTITY.fullmatch(version) or not IDENTITY.fullmatch(revision):
        raise ValueError('invalid release identity')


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


def build_inventory(images, version, revision, *, services=None, profile='reference'):
    """Return a canonical inventory from reference -> docker inspect object."""
    _validate_identity(version, revision)
    if not isinstance(services, dict) or not services:
        raise ValueError('service image mapping is required')
    image_environment(profile)
    if profile == 'single-node' and set(services) != SINGLE_NODE_SERVICES:
        raise ValueError('single-node service mapping must be exact')
    service_images = {}
    for service, reference in services.items():
        if reference not in images:
            raise ValueError('Compose service image is missing from inventory')
        if (
            service == 'linux-agent-journald'
            and not is_canonical_digest_reference(reference)
        ):
            raise ValueError(
                'journald image must use one canonical digest reference',
            )
        service_images[service] = reference
    first_party_references = {
        reference
        for service, reference in service_images.items()
        if service in FIRST_PARTY_SERVICES
    }
    by_id = {}
    for reference, details in images.items():
        image_id = details.get('Id')
        if not isinstance(image_id, str) or not IMAGE_ID.fullmatch(image_id):
            raise ValueError('invalid image ID')
        labels = details.get('Config', {}).get('Labels') or {}
        clicksec_image = reference in first_party_references
        if clicksec_image:
            actual = {name: labels.get(key) for name, key in LABELS.items()}
            if any(value in (None, '') for value in actual.values()):
                raise ValueError('ClickSec image has a missing release label')
            expected = {
                'source': source_address(),
                'revision': revision,
                'version': version,
            }
            if actual != expected:
                raise ValueError('ClickSec image release identity mismatch')
        item = by_id.setdefault(
            image_id,
            {
                'id': image_id,
                'references': [],
                'loadReferences': set(),
                'repoDigests': set(),
                'releaseLabels': {},
            },
        )
        if profile == 'single-node':
            platform = {'os': details.get('Os'), 'architecture': details.get('Architecture')}
            if platform != {'os': 'linux', 'architecture': 'amd64'}:
                raise ValueError('single-node images require linux/amd64')
            repo_digests = details.get('RepoDigests')
            if not isinstance(repo_digests, list) or not repo_digests or any(
                    not is_canonical_digest_reference(value) for value in repo_digests):
                raise ValueError('single-node images require actual repository manifest digests')
            item['platform'] = platform
        item['references'].append(reference)
        item['loadReferences'].add(_load_reference(reference))
        item['repoDigests'].update(details.get('RepoDigests') or [])
        if clicksec_image:
            item['releaseLabels'] = {
                name: labels[key] for name, key in LABELS.items()
            }

    canonical = []
    for item in by_id.values():
        canonical.append(
            {
                **item,
                'references': sorted(item['references']),
                'loadReferences': sorted(item['loadReferences']),
                'repoDigests': sorted(item['repoDigests']),
            },
        )
    canonical.sort(key=lambda item: item['id'])
    return {
        'release': {'version': version, 'revision': revision},
        **({'profile': profile, 'platform': 'linux/amd64'} if profile != 'reference' else {}),
        'images': canonical,
        'services': dict(sorted(service_images.items())),
    }


def build_release_environment(inventory):
    environment = {}
    for service, variable in image_environment(inventory.get('profile', 'reference')).items():
        reference = inventory.get('services', {}).get(service)
        load_reference = _load_reference(reference) if reference else None
        matches = [
            item
            for item in inventory['images']
            if reference in item['references']
            and load_reference in item['loadReferences']
        ]
        if len(matches) != 1:
            raise ValueError('offline release image mapping is incomplete')
        environment[variable] = load_reference
    return dict(sorted(environment.items()))


def _write_release_environment(path, environment):
    path.write_text(
        ''.join(f'{name}={reference}\n' for name, reference in environment.items()),
    )


def _validate_release_environment(path, profile='reference'):
    if path.is_symlink() or not path.is_file():
        raise ValueError('release environment missing')
    values = {}
    for line in path.read_text().splitlines():
        name, separator, reference = line.partition('=')
        if separator != '=' or name in values:
            raise ValueError('invalid release environment')
        values[name] = reference
    if set(values) != set(image_environment(profile).values()):
        raise ValueError('release environment image mapping is incomplete')
    if any(not REFERENCE.fullmatch(value) or '@' in value for value in values.values()):
        raise ValueError('invalid release environment image reference')
    return values


def _docker(arguments, *, stdout=subprocess.PIPE):
    result = subprocess.run(
        ['docker', *arguments],
        stdout=stdout,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode:
        raise RuntimeError('docker operation failed: ' + arguments[0])
    return result.stdout


def _compose_arguments():
    project = os.environ.get('CLICKSEC_PROJECT', 'clicksec')
    files = os.environ.get(
        'CLICKSEC_COMPOSE_FILES',
        'docker-compose.yml:docker-compose.reference.yml',
    ).split(':')
    arguments = ['compose', '-p', project]
    for filename in files:
        path = Path(filename).resolve()
        if not path.is_file():
            raise ValueError('compose file missing')
        arguments.extend(['-f', str(path)])
    return arguments


# Project only release metadata. Container/image environments are never inputs.
IMAGE_METADATA_FORMAT = (
    '[{"Id":{{json .Id}},"Os":{{json .Os}},'
    '"Architecture":{{json .Architecture}},"RepoDigests":{{json .RepoDigests}},'
    '"Config":{"Labels":{{json .Config.Labels}}}}]'
)


def _inspect_release_images(profile='reference'):
    compose = _compose_arguments()
    profiles = ['--profile', 'preview', '--profile', 'release'] if profile == 'reference' else []
    output = _docker(compose + profiles + ['config', '--format', 'json'])
    rendered = json.loads(output)
    rendered_services = rendered.get('services')
    if not isinstance(rendered_services, dict) or not rendered_services:
        raise ValueError('release contains no Compose services')
    services = {}
    for service, configuration in rendered_services.items():
        reference = configuration.get('image')
        if not isinstance(reference, str) or not REFERENCE.fullmatch(reference):
            raise ValueError('Compose service image is invalid')
        services[service] = reference
    references = sorted(set(services.values()))
    if not references:
        raise ValueError('release contains no images')
    inspected = {}
    for reference in references:
        details = json.loads(_docker(['image', 'inspect', '--format', IMAGE_METADATA_FORMAT, reference]))
        if len(details) != 1:
            raise ValueError('configured image is missing')
        inspected[reference] = details[0]
    return inspected, dict(sorted(services.items()))


def _prepare_load_references(inventory):
    for item in inventory['images']:
        for reference in item['loadReferences']:
            try:
                details = json.loads(_docker(['image', 'inspect', '--format', IMAGE_METADATA_FORMAT, reference]))[0]
            except RuntimeError:
                details = None
            if details is None or details.get('Id') != item['id']:
                _docker(['image', 'tag', item['id'], reference])
                details = json.loads(_docker(['image', 'inspect', '--format', IMAGE_METADATA_FORMAT, reference]))[0]
            if details.get('Id') != item['id']:
                raise ValueError('load reference differs from release image ID')


def create_bundle(root, version, revision, profile='reference'):
    if root.exists():
        raise ValueError('bundle directory already exists')
    image_environment(profile)
    images, services = _inspect_release_images(profile)
    inventory = build_inventory(
        images,
        version,
        revision,
        services=services,
        profile=profile,
    )
    _prepare_load_references(inventory)
    root.mkdir(parents=True, mode=0o700)
    archive = root / 'images.tar'
    environment = root / 'release.env'
    loader = root / 'release_bundle.py'
    try:
        shutil.copyfile(Path(__file__).resolve(), loader)
        loader.chmod(0o555)
        _write_release_environment(
            environment,
            build_release_environment(inventory),
        )
        _docker(
            ['image', 'save', '--output', str(archive),
             *[reference for item in inventory['images']
               for reference in item['loadReferences']]],
        )
        manifest = {
            'version': 1,
            **inventory,
            'archive': {'name': archive.name, 'sha256': sha256(archive)},
            'environment': {
                'name': environment.name,
                'sha256': sha256(environment),
            },
            'loader': {'name': loader.name, 'sha256': sha256(loader)},
        }
        (root / 'manifest.json').write_text(
            json.dumps(manifest, indent=2, sort_keys=True) + '\n',
        )
        validate_bundle(root)
        return manifest
    except Exception:
        shutil.rmtree(root, ignore_errors=True)
        raise


def validate_bundle(root):
    manifest_path = root / 'manifest.json'
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError('release manifest missing')
    manifest = json.loads(manifest_path.read_text())
    if manifest.get('version') != 1:
        raise ValueError('unsupported release bundle version')
    release = manifest.get('release', {})
    _validate_identity(release.get('version', ''), release.get('revision', ''))
    archive_details = manifest.get('archive', {})
    name = archive_details.get('name')
    if name != 'images.tar' or PurePosixPath(name).name != name:
        raise ValueError('unsafe bundle filename')
    archive = root / name
    if archive.is_symlink() or not archive.is_file():
        raise ValueError('release image archive missing')
    if sha256(archive) != archive_details.get('sha256'):
        raise ValueError('release image archive checksum mismatch')
    environment_details = manifest.get('environment', {})
    environment_name = environment_details.get('name')
    if environment_name != 'release.env':
        raise ValueError('unsafe release environment filename')
    environment = root / environment_name
    profile = manifest.get('profile', 'reference')
    release_environment = _validate_release_environment(environment, profile)
    if sha256(environment) != environment_details.get('sha256'):
        raise ValueError('release environment checksum mismatch')
    loader_details = manifest.get('loader', {})
    loader_name = loader_details.get('name')
    if loader_name != 'release_bundle.py':
        raise ValueError('unsafe release loader filename')
    loader = root / loader_name
    if loader.is_symlink() or not loader.is_file():
        raise ValueError('release loader missing')
    if sha256(loader) != loader_details.get('sha256'):
        raise ValueError('release loader checksum mismatch')
    if not manifest.get('images'):
        raise ValueError('release image inventory missing')
    for item in manifest['images']:
        if not IMAGE_ID.fullmatch(item.get('id', '')):
            raise ValueError('invalid release image ID')
        for key in ('references', 'loadReferences'):
            references = item.get(key)
            if not isinstance(references, list) or not references:
                raise ValueError('release image references missing')
            if references != sorted(set(references)):
                raise ValueError('release image references are not canonical')
            if any(not REFERENCE.fullmatch(reference) for reference in references):
                raise ValueError('invalid release image reference')
        if any('@' in reference for reference in item['loadReferences']):
            raise ValueError('load reference must be a restorable tag')
    journald_reference = manifest.get('services', {}).get(
        'linux-agent-journald',
    )
    if profile == 'reference' and not is_canonical_digest_reference(journald_reference):
        raise ValueError('journald image must use one canonical digest reference')
    if profile == 'single-node':
        if set(manifest.get('services', {})) != SINGLE_NODE_SERVICES:
            raise ValueError('single-node service mapping must be exact')
        if manifest.get('platform') != 'linux/amd64':
            raise ValueError('invalid single-node platform')
        for item in manifest['images']:
            if item.get('platform') != {'os': 'linux', 'architecture': 'amd64'}:
                raise ValueError('invalid single-node image platform')
            repo_digests = item.get('repoDigests')
            if not isinstance(repo_digests, list) or not repo_digests or repo_digests != sorted(set(repo_digests)) or any(
                    not is_canonical_digest_reference(value) for value in repo_digests):
                raise ValueError('single-node manifest repository digests missing or invalid')
    if release_environment != build_release_environment(manifest):
        raise ValueError('release environment image mapping differs from manifest')
    return manifest


def seal_bundle(root):
    """Write the transfer checksum set and return its out-of-band digest."""
    lines = []
    manifest = validate_bundle(root)
    profile = manifest.get('profile', 'reference')
    expected = set(sealed_file_names(profile))
    if profile == 'single-node':
        actual = {str(path.relative_to(root)) for path in root.rglob('*')
                  if not path.is_dir()}
        if actual - {'SHA256SUMS'} != expected:
            raise ValueError('single-node bundle file set differs from contract')
    for name in sealed_file_names(profile):
        artifact = root / name
        if artifact.is_symlink() or not artifact.is_file():
            raise ValueError('release sealing artifact missing: ' + name)
        lines.append(f'{sha256(artifact)}  {name}\n')
    temporary = root / '.SHA256SUMS.tmp'
    checksums = root / 'SHA256SUMS'
    temporary.write_text(''.join(lines))
    temporary.replace(checksums)
    return sha256(checksums)


def load_bundle(root):
    manifest = validate_bundle(root)
    _docker(['image', 'load', '--input', str(root / 'images.tar')])
    inspected = {}
    for item in manifest['images']:
        for reference in item['loadReferences']:
            details = json.loads(_docker(['image', 'inspect', '--format', IMAGE_METADATA_FORMAT, reference]))
            if len(details) != 1 or details[0].get('Id') != item['id']:
                raise ValueError('loaded image reference differs from manifest')
            inspected[reference] = details[0]
    original_references = {}
    for item in manifest['images']:
        details = inspected[item['loadReferences'][0]]
        for reference in item['references']:
            original_references[reference] = details
    current = build_inventory(
        original_references,
        manifest['release']['version'],
        manifest['release']['revision'],
        services=manifest['services'],
        profile=manifest.get('profile', 'reference'),
    )
    expected_ids = [item['id'] for item in manifest['images']]
    if [item['id'] for item in current['images']] != expected_ids:
        raise ValueError('loaded image inventory differs from release bundle')
    return manifest


NODE_METADATA_ROOTS = ('app/node_modules/', 'app/packages/api/node_modules/',
                       'app/packages/app/node_modules/',
                       'app/packages/common-utils/node_modules/',
                       'usr/local/lib/node_modules/', 'usr/lib/mongosh/node_modules/')
SENSITIVE_METADATA_COMPONENTS = {'.ssh', '.aws', '.azure', '.config', '.gnupg',
                                 'credentials', 'secrets', 'private', 'keystore',
                                 'auth.json', '.npmrc', '.netrc'}


def inspect_image_dependencies(image_id, evidence_root):
    """Read only package/license/build metadata from a stopped image container."""
    if not IMAGE_ID.fullmatch(image_id):
        raise ValueError('invalid inventory image identity')
    evidence_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    name = 'clicksec-image-inventory-' + uuid.uuid4().hex
    container_id = _docker(['create', '--name', name, '--network', 'none',
                            '--read-only', '--cap-drop', 'ALL',
                            '--security-opt', 'no-new-privileges:true',
                            image_id, '/bin/true']).decode().strip()
    if not re.fullmatch(r'[0-9a-f]{64}', container_id):
        raise ValueError('invalid owned inventory container identity')
    licenses, packages, operating_system, go_binaries = [], [], [], []
    scanned = 0
    process = None
    anonymous_volumes = []
    try:
        anonymous_volumes = _docker([
            'inspect', '--format',
            '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}',
            container_id,
        ]).decode().splitlines()
        anonymous_volumes = [value for value in anonymous_volumes if value]
        if any(not re.fullmatch(r'[0-9a-f]{64}', value) for value in anonymous_volumes):
            raise ValueError('invalid owned anonymous volume identity')
        process = subprocess.Popen(['docker', 'export', container_id],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        with tempfile.TemporaryDirectory(dir=evidence_root, prefix='image-metadata-') as temporary:
            with tarfile.open(fileobj=process.stdout, mode='r|') as archive:
                for member in archive:
                    scanned += 1
                    path = PurePosixPath(member.name)
                    if (not member.isfile() or path.is_absolute() or '..' in path.parts or
                            any(part.startswith('.env') or part.lower() in
                                SENSITIVE_METADATA_COMPONENTS for part in path.parts)):
                        continue
                    node_metadata = any(str(path).startswith(root) for root in NODE_METADATA_ROOTS)
                    is_package = node_metadata and path.name == 'package.json'
                    is_license = ((node_metadata or path.parts[0] == 'licenses') and
                                  re.fullmatch(r'(LICENSE|LICENCE|NOTICE|COPYING|COPYRIGHT)(\.[A-Za-z0-9_-]+)?', path.name, re.I))
                    is_os = member.name in ('lib/apk/db/installed', 'var/lib/dpkg/status')
                    is_go = member.name in ('opampsupervisor', 'otelcontribcol', 'otelcol-contrib',
                                             'usr/local/bin/migrate', 'usr/local/bin/opampsupervisor',
                                             'usr/local/bin/supervisor-config', 'usr/local/bin/gosu',
                                             'opt/clicksec/bin/age', 'opt/clicksec/bin/age-keygen')
                    if not (is_package or is_license or is_os or is_go):
                        continue
                    if is_go:
                        go = shutil.which('go', path=str(Path.home() / '.local/bin') + ':/usr/local/go/bin:/usr/bin:/bin')
                        if not go:
                            raise ValueError('Go tool required for actual image build inventory')
                        binary = Path(temporary) / hashlib.sha256(member.name.encode()).hexdigest()
                        checksum = hashlib.sha256()
                        size = 0
                        with archive.extractfile(member) as source, binary.open('xb') as output:
                            for block in iter(lambda: source.read(1024 * 1024), b''):
                                checksum.update(block)
                                output.write(block)
                                size += len(block)
                        if size != member.size:
                            raise ValueError('Go binary archive size mismatch')
                        result = subprocess.run([go, 'version', '-m', str(binary)],
                                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                                env={'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent',
                                                     'GOENV': 'off', 'GOTOOLCHAIN': 'local', 'GOPROXY': 'off'})
                        if result.returncode:
                            raise ValueError('Go image build metadata inspection failed')
                        output = result.stdout.decode().splitlines()
                        go_binaries.append({'path': member.name, 'sha256': checksum.hexdigest(),
                                            'bytes': size,
                                            'toolchain': output[0].split(': ', 1)[-1] if output else '',
                                            'buildInfo': '\n'.join(output[1:])})
                        continue
                    if member.size > 16 * 1024 * 1024:
                        raise ValueError('image dependency metadata exceeds explicit parser bound')
                    content = archive.extractfile(member).read()
                    if len(content) != member.size:
                        raise ValueError('image dependency metadata size mismatch')
                    checksum = hashlib.sha256(content).hexdigest()
                    if is_package:
                        package = json.loads(content)
                        packages.append({'path': member.name, 'name': package.get('name'),
                                         'version': package.get('version'),
                                         'declaredLicense': package.get('license'), 'sha256': checksum})
                    elif is_license:
                        notice = {'path': member.name, 'sha256': checksum,
                                  'bytes': len(content),
                                  'contentBase64': base64.b64encode(content).decode('ascii')}
                        try:
                            notice['text'] = content.decode('utf-8')
                        except UnicodeDecodeError:
                            notice['textEncoding'] = 'binary; exact bytes in contentBase64'
                        licenses.append(notice)
                    elif is_os:
                        text = content.decode('utf-8')
                        records = []
                        for paragraph in text.split('\n\n'):
                            fields = {}
                            for line in paragraph.splitlines():
                                key, separator, value = line.partition(':')
                                if separator:
                                    fields[key] = value.strip()
                            if member.name.startswith('lib/apk'):
                                if 'P' in fields:
                                    records.append({key: fields.get(field) for key, field in
                                                    [('name', 'P'), ('version', 'V'), ('architecture', 'A'), ('license', 'L')]})
                            elif 'Package' in fields:
                                records.append({key: fields.get(field) for key, field in
                                                [('name', 'Package'), ('version', 'Version'), ('architecture', 'Architecture'), ('status', 'Status')]})
                        operating_system.append({'path': member.name, 'sha256': checksum, 'packages': records})
            if process.wait() != 0:
                raise RuntimeError('owned image metadata export failed')
        inventory = {'imageId': image_id, 'method': 'stopped-network-none-container-allowlisted-export',
                'containerId': container_id, 'containerRemoved': True, 'archiveMembersVisited': scanned,
                'anonymousVolumeIds': sorted(anonymous_volumes), 'anonymousVolumesRemoved': True,
                'nodePackages': sorted(packages, key=lambda item: item['path']),
                'licenseTexts': sorted(licenses, key=lambda item: item['path']),
                'osPackages': operating_system, 'goBinaries': go_binaries}
    finally:
        if process is not None and process.poll() is None:
            process.kill()
            process.wait()
        _docker(['rm', '-v', container_id])
        remaining = _docker(['container', 'ls', '--all', '--no-trunc',
                             '--filter', 'id=' + container_id, '--format', '{{.ID}}'])
        if remaining.strip():
            raise RuntimeError('owned inventory container cleanup not verified')
        for volume in anonymous_volumes:
            remaining = _docker(['volume', 'ls', '--filter', 'name=^' + volume + '$',
                                 '--format', '{{.Name}}'])
            if remaining.strip():
                raise RuntimeError('owned inventory volume cleanup not verified')
    return inventory


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest='operation', required=True)
    bundle = subparsers.add_parser('bundle')
    bundle.add_argument('directory', type=Path)
    bundle.add_argument('--version', required=True)
    bundle.add_argument('--revision', required=True)
    bundle.add_argument('--profile', choices=['reference', 'single-node'], default='reference')
    for operation in ('check', 'load', 'seal'):
        command = subparsers.add_parser(operation)
        command.add_argument('directory', type=Path)
    args = parser.parse_args()
    root = args.directory.resolve()
    if args.operation == 'bundle':
        create_bundle(root, args.version, args.revision, args.profile)
    elif args.operation == 'check':
        validate_bundle(root)
    elif args.operation == 'seal':
        print('release_checksums_sha256=' + seal_bundle(root))
    else:
        load_bundle(root)
    print('[release] ' + args.operation + ' passed: ' + str(root), file=sys.stderr)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, RuntimeError, OSError, KeyError, json.JSONDecodeError) as error:
        print('[release] FAILED: ' + str(error), file=sys.stderr)
        sys.exit(1)
