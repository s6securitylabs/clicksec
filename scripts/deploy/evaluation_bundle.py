#!/usr/bin/env python3
"""Build an offline private evaluation bundle from pinned, locally built images."""
import argparse
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import xml.etree.ElementTree as ET

from evaluation_install import RECOVERY_FILES


def run(args, **kwargs):
    return subprocess.check_output(args, **kwargs)


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def source_address():
    """The address that the images of this release must name as their source."""
    address = os.environ.get('CLICKSEC_SOURCE_URL', '').strip()
    if not address:
        raise ValueError(
            'CLICKSEC_SOURCE_URL is not set. Set it to the address where people find the source of '
            'this release: a release must name its source (AGPL), and every image is checked for it')
    return address


def verify_committed_inputs(source, names):
    if run(['git', '-C', str(source), 'diff', 'HEAD', '--name-only']).strip():
        raise ValueError('evaluation source must be committed')
    for name in names:
        path = source / name
        if Path(name).is_absolute() or '..' in Path(name).parts or path.is_symlink() or not path.is_file():
            raise ValueError('material input must be a regular committed file')
        try:
            blob = run(['git', '-C', str(source), 'show', 'HEAD:' + name], stderr=subprocess.DEVNULL)
        except subprocess.CalledProcessError as error:
            raise ValueError('material input is absent from committed source') from error
        if path.read_bytes() != blob:
            raise ValueError('material input differs from committed source')


def verify_reused_application(source, path, pin, app_image, compiled_manifest, details):
    """Bind immutable application bytes separately from packaging source/version."""
    if not re.fullmatch(r'[0-9a-f]{64}', pin or '') or digest(path) != pin:
        raise ValueError('accepted application identity fingerprint differs')
    identity = json.loads(path.read_text())
    revision = identity.get('revision', '')
    labels = details.get('Config', {}).get('Labels') or {}
    if (not re.fullmatch(r'[0-9a-f]{40}', revision) or
            not re.fullmatch(r'0\.3\.0-[A-Za-z0-9.-]+', identity.get('version', '')) or
            identity.get('imageId') != app_image or details.get('Id') != app_image or
            identity.get('platform') != 'linux/amd64' or
            (details.get('Os'), details.get('Architecture')) != ('linux', 'amd64') or
            identity.get('compiledManifestSHA256') != digest(compiled_manifest) or
            labels.get('org.opencontainers.image.source') != source_address() or
            labels.get('org.opencontainers.image.revision') != revision or
            labels.get('org.opencontainers.image.version') != identity.get('version') or
            labels.get('io.clicksec.build.compiled-manifest') != identity.get('compiledManifestSHA256') or
            labels.get('io.clicksec.build.runtime-manifest') != identity.get('runtimeManifestSHA256') or
            not re.fullmatch(r'[0-9a-f]{64}', identity.get('runtimeManifestSHA256', ''))):
        raise ValueError('reused application image differs from its accepted identity')
    run(['git', '-C', str(source), 'merge-base', '--is-ancestor', revision, 'HEAD'])
    if run(['git', '-C', str(source), 'diff', '--name-only', revision, 'HEAD', '--',
            'packages/api', 'packages/app', 'packages/common-utils']).strip():
        raise ValueError('application source changed since the reused image')
    return identity


def copy_programs(source, output):
    for name in ['release_bundle.py', *sorted(RECOVERY_FILES)]:
        shutil.copyfile(source / 'scripts/deploy' / name, output / name)
    shutil.copyfile(source / 'scripts/deploy/evaluation_install.py', output / 'single_node_install.py')


def produce(source, base, base_pin, app_image, compiled_manifest, source_paths, source_paths_pin, output, fleet_config=False, detection_history=False, case_findings=False, version=None, application_identity=None, application_identity_pin=None):
    source, base, output = source.resolve(), base.resolve(), output.resolve()
    if output.exists():
        raise ValueError('evaluation bundle destination must be new')
    verify_committed_inputs(source, [
        'scripts/deploy/evaluation_bundle.py', 'scripts/deploy/evaluation_install.py',
        'scripts/deploy/single_node_install.py', 'scripts/deploy/release_bundle.py',
        *('scripts/deploy/' + name for name in sorted(RECOVERY_FILES)),
        'docs/clicksec/evaluation-package.md',
        'docs/clicksec/pipeline-sample-preview.md', 'docker/evaluation/Dockerfile'])
    revision = run(['git', '-C', str(source), 'rev-parse', 'HEAD']).decode().strip()
    detection_history = detection_history or case_findings
    fleet_config = fleet_config or detection_history
    profile = 'single-node-case-v03' if case_findings else ('single-node-detection-v03' if detection_history else ('single-node-fleet-v03' if fleet_config else 'single-node-collection'))
    default_version = '0.3.0-dev.4' if case_findings else ('0.3.0-dev.2' if detection_history else ('0.3.0-dev.1' if fleet_config else '0.2.0-dev.3'))
    version = version or default_version
    reused = version == '0.3.0-dev.5'
    if ((version != default_version and not (case_findings and reused)) or
            reused != bool(application_identity and application_identity_pin) or
            (not reused and (application_identity or application_identity_pin))):
        raise ValueError('unsupported evaluation package/application binding')
    if case_findings:
        verify_committed_inputs(source, ['docs/clicksec/supported-cases.md'])
    if reused:
        verify_committed_inputs(source, ['docs/clicksec/evaluation-package-v03.md',
                                         'docker-compose.reference.yml'])
    if detection_history:
        verify_committed_inputs(source, ['docs/clicksec/supported-detections.md'])
    if fleet_config:
        verify_committed_inputs(source, ['docs/clicksec/supported-fleet.md'])
    spec = importlib.util.spec_from_file_location('core_installer', source / 'scripts/deploy/single_node_install.py')
    core = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(core)
    core.verify_bundle(base, base_pin)
    spec = importlib.util.spec_from_file_location('evaluation_installer', source / 'scripts/deploy/evaluation_install.py')
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    compose = json.loads((base / 'compose.json').read_text())
    # The image entrypoint must preserve the mounted, restricted user definitions.
    ch_env = compose['services']['ch-server']['environment']
    ch_env.pop('CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT', None)
    ch_env['CLICKHOUSE_SKIP_USER_SETUP'] = '1'
    compose['networks']['preview'] = {'internal': True}
    app = compose['services']['app']
    app['image'] = app_image
    app['networks'] = ['internal', 'preview']
    app['environment']['CLICKSEC_EVALUATION_PREVIEW'] = 'true'
    app['environment']['CLICKSEC_COLLECTION_ENABLED'] = 'true'
    if fleet_config:
        app['environment']['CLICKSEC_FLEET_CONFIG_ENABLED'] = 'true'
    else:
        app['environment'].pop('CLICKSEC_FLEET_CONFIG_ENABLED', None)
    if detection_history:
        app['environment']['CLICKSEC_DETECTION_HISTORY_ENABLED'] = 'true'
    else:
        app['environment'].pop('CLICKSEC_DETECTION_HISTORY_ENABLED', None)
    if case_findings:
        app['environment']['CLICKSEC_CASE_FINDINGS_ENABLED'] = 'true'
    else:
        app['environment'].pop('CLICKSEC_CASE_FINDINGS_ENABLED', None)
    auth = {'type': 'bind', 'source': '@installation/preview-runner-auth',
            'target': '/run/secrets/clicksec_preview_runner_auth', 'read_only': True,
            'bind': {'create_host_path': False}}
    app['volumes'].append(auth.copy())
    compose['services']['clicksec-preview-runner'] = {
        'image': app_image, 'platform': 'linux/amd64', 'pull_policy': 'never',
        'restart': 'unless-stopped', 'networks': ['preview'], 'volumes': [auth.copy()],
        'ports': [], **installer.runner_restrictions()}
    if reused:
        for service, definition in compose['services'].items():
            definition.update(installer.evaluation_limits(service))
        # The accepted Mongo health command has no shell child per check.
        compose['services']['db']['healthcheck'] = {
            'test': ['CMD', 'mongosh', '--quiet', '--eval',
                     'quit(db.hello().isWritablePrimary ? 0 : 1)'],
            'interval': '5s', 'timeout': '3s', 'retries': 20, 'start_period': '10s'}
        compose['services']['db']['command'] += ['--wiredTigerCacheSizeGB', '0.25']
    image_ids = sorted({item['image'] for item in compose['services'].values()})
    images = []
    application = None
    for identity in image_ids:
        if not re.fullmatch(r'sha256:[a-f0-9]{64}', identity):
            raise ValueError('immutable image IDs required')
        details = json.loads(run(['docker', 'image', 'inspect', identity]))[0]
        if details['Id'] != identity or details['Os'] != 'linux' or details['Architecture'] != 'amd64':
            raise ValueError('image identity or platform mismatch')
        labels = details['Config'].get('Labels') or {}
        if identity == app_image and reused:
            application = verify_reused_application(source, Path(application_identity), application_identity_pin,
                                                    app_image, compiled_manifest, details)
        elif identity == app_image and (labels.get('org.opencontainers.image.revision') != revision or
                                      labels.get('org.opencontainers.image.version') != version or
                                      labels.get('io.clicksec.build.compiled-manifest') != digest(compiled_manifest)):
            raise ValueError('app image does not bind final source and compiled inputs')
        images.append({'id': identity, 'references': [identity], 'platform': {'os': 'linux', 'architecture': 'amd64'},
                       'releaseLabels': labels})
    manifest = {'profile': profile, 'platform': 'linux/amd64',
                'release': {'version': version, 'revision': revision},
                'services': {name: item['image'] for name, item in compose['services'].items()}, 'images': images}
    if application:
        manifest['application'] = application
        manifest['applicationIdentitySHA256'] = application_identity_pin
    installer.validate_compose(compose, manifest, base)
    output.mkdir(mode=0o700, parents=True)
    for name in ['LICENSE', 'NOTICE.md', 'dependency-inventory.json', *core.MOUNTS.values()]:
        target = output / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(base / name, target)
    for name in core.MOUNTS.values():
        (output / name).chmod(0o644)
    if reused:
        # Apply the already exercised small-fixture cache/pool settings to the
        # shipped configuration, preserving the existing users and storage paths.
        config_path = output / 'assets/config.xml'
        tree = ET.parse(config_path)
        settings = {'max_server_memory_usage': '650000000', 'mark_cache_size': '33554432',
                    'uncompressed_cache_size': '33554432', 'background_pool_size': '4',
                    'background_schedule_pool_size': '16', 'background_buffer_flush_schedule_pool_size': '4',
                    'background_message_broker_schedule_pool_size': '4',
                    'background_distributed_schedule_pool_size': '4',
                    'merge_tree/number_of_free_entries_in_pool_to_execute_mutation': '2',
                    'merge_tree/number_of_free_entries_in_pool_to_lower_max_size_of_merge': '2',
                    'merge_tree/number_of_free_entries_in_pool_to_execute_optimize_entire_partition': '2'}
        for name, value in settings.items():
            parent = tree.getroot()
            for part in name.split('/'):
                child = parent.find(part)
                if child is None:
                    child = ET.SubElement(parent, part)
                parent = child
            parent.text = value
        tree.write(config_path, encoding='unicode')
    copy_programs(source, output)
    guide = 'docs/clicksec/supported-cases.md' if case_findings else ('docs/clicksec/supported-detections.md' if detection_history else ('docs/clicksec/supported-fleet.md' if fleet_config else 'docs/clicksec/evaluation-package.md'))
    if reused:
        guide = 'docs/clicksec/evaluation-package-v03.md'
    shutil.copyfile(source / guide, output / 'INSTALL.md')
    shutil.copyfile(source / 'docs/clicksec/pipeline-sample-preview.md', output / 'PIPELINES.md')
    (output / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    (output / 'compose.json').write_text(json.dumps(compose, indent=2) + '\n')
    (output / 'release.env').write_text('CLICKSEC_RELEASE_VERSION=' + version + '\nCLICKSEC_RELEASE_REVISION=' + revision + '\n')
    # Reuse the already approved source exclusion list. Read committed Git blobs,
    # never inherited .env, worktree credentials, dependencies or runtime files.
    if digest(source_paths) != source_paths_pin:
        raise ValueError('reviewed source selection fingerprint differs')
    selected = json.loads(source_paths.read_text())
    if not isinstance(selected, list) or not all(isinstance(name, str) for name in selected):
        raise ValueError('reviewed source selection must be explicit paths')
    approved = set(selected)
    changed = run(['git', '-C', str(source), 'diff', '--name-only', 'f8b5359dcc478ef74a165f3d49cb95bc1fae8dad', revision]).decode().splitlines()
    for name in changed:
        if name not in approved and name not in {'packages/app/tests/e2e/reference/pipeline-sample-preview.reference.spec.ts', 'packages/app/tests/e2e/reference/pipeline-collection.reference.spec.ts'} and not (name.startswith(('packages/api/src/', 'packages/app/src/pipelines/', 'scripts/deploy/', 'docker/evaluation/', 'docs/clicksec/')) and name.endswith(('.ts', '.py', '.md', 'Dockerfile'))):
            raise ValueError('new source path outside evaluation source contract')
        approved.add(name)
    entries = []
    with (output / 'source.tar.gz').open('xb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', mtime=0) as zipped, tarfile.open(fileobj=zipped, mode='w') as archive:
        for name in sorted(approved):
            if any(part.startswith('.env') or part in {'.git', 'node_modules', 'private', 'secrets', '.ssh', '.aws', '.config'} for part in Path(name).parts):
                raise ValueError('excluded source path')
            entry = run(['git', '-C', str(source), 'ls-tree', revision, '--', name]).decode().strip()
            if not entry:
                continue
            mode, kind, rest = entry.split(' ', 2)
            if kind != 'blob' or mode not in {'100644', '100755'}:
                raise ValueError('source must be a regular Git blob')
            data = run(['git', '-C', str(source), 'show', revision + ':' + name])
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), (0o755 if mode == '100755' else 0o644), 0
            archive.addfile(info, io.BytesIO(data))
            entries.append({'path': name, 'mode': mode, 'sha256': hashlib.sha256(data).hexdigest(), 'origin': 'git'})
    (output / 'source-manifest.json').write_text(json.dumps({'head': revision, 'entries': entries}, indent=2) + '\n')
    provenance = {'revision': revision, 'profile': manifest['profile'], 'images': images,
                  'compiledManifestSHA256': digest(compiled_manifest), 'baseChecksumsSHA256': base_pin,
                  'sourceSelectionSHA256': source_paths_pin, 'sourceScope': 'Previously reviewed public product-source subset plus scoped committed evaluation changes; no original history or complete build-source/source-offer claim',
                  'reuse': 'Pinned f8 dependencies/Collector/databases; compiled API/common/UI inputs bound by the compiled manifest. No dependency update or binary-reproduction claim.',
                  'noticeScope': 'Retained f8 dependency inventory and notices; historical open terms/provenance/legal decisions remain open.'}
    if application:
        provenance.update(application=application, applicationIdentitySHA256=application_identity_pin,
                          packageVersion=version, packagingRevision=revision,
                          carriedInventorySHA256=digest(base / 'dependency-inventory.json'),
                          carriedNoticeSHA256=digest(base / 'NOTICE.md'),
                          componentBindings=[{'imageId': image['id'],
                            'services': sorted(name for name, identity in manifest['services'].items() if identity == image['id']),
                            'version': image['releaseLabels'].get('org.opencontainers.image.version'),
                            'sourceRevision': image['releaseLabels'].get('org.opencontainers.image.revision'),
                            'inventoryScope': ('Historical dependency observations only; not a complete inventory of this rebuilt application'
                              if image['id'] == app_image else 'Unchanged image ID carried from the pinned base inventory')}
                            for image in images])
    (output / 'build-provenance.json').write_text(json.dumps(provenance, indent=2) + '\n')
    subprocess.run(['docker', 'image', 'save', '--output', str(output / 'images.tar'), *image_ids], check=True)
    actual = {p.relative_to(output).as_posix() for p in output.rglob('*') if p.is_file()}
    if actual != installer.FILES:
        raise ValueError('evaluation package member set incomplete')
    (output / 'SHA256SUMS').write_text(''.join(digest(output / name) + '  ' + name + '\n' for name in sorted(installer.FILES)))
    pin = digest(output / 'SHA256SUMS')
    installer.verify_bundle(output, pin)
    return {'bundle': str(output), 'revision': revision, 'checksumsSHA256': pin, 'imageIds': image_ids}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fleet-config', action='store_true', help='Build the limited v0.3 edge configuration installation')
    parser.add_argument('--case-findings', action='store_true', help='Build the limited v0.3 historical finding and case installation')
    parser.add_argument('--detection-history', action='store_true', help='Build the limited v0.3 ordinary detection history installation')
    parser.add_argument('--version', help='Explicit supported package version')
    parser.add_argument('--application-identity', type=Path, help='Pinned accepted application receipt for dev.5')
    parser.add_argument('--application-identity-sha256', help='Independent fingerprint of the application receipt')
    for name in ['source', 'base', 'base_pin', 'app_image', 'compiled_manifest', 'source_paths', 'source_paths_pin', 'output']:
        parser.add_argument(name)
    args = parser.parse_args()
    print(json.dumps(produce(Path(args.source), Path(args.base), args.base_pin, args.app_image, Path(args.compiled_manifest), Path(args.source_paths), args.source_paths_pin, Path(args.output), args.fleet_config, args.detection_history, args.case_findings, args.version, args.application_identity, args.application_identity_sha256), indent=2))
