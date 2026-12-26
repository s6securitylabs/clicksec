#!/usr/bin/env python3
"""Install a sealed private ClickSec pipeline evaluation bundle."""
import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys

# Everything that recovery.py uses, directly or through other files. A test compares this.
RECOVERY_FILES = {
    'clicksec-backup-receiver.py',
    'recovery.py', 'recovery_copy.py', 'recovery_database.py', 'recovery_docker.py',
    'recovery_dump.cjs', 'recovery_events.py', 'recovery_manifest.py', 'recovery_new_host.py',
    'recovery_pieces.cjs', 'recovery_queue.py', 'recovery_running.py', 'recovery_status.py',
}
FILES = {
    'manifest.json', 'release.env', 'release_bundle.py', 'images.tar',
    'source.tar.gz', 'compose.json', 'single_node_install.py',
    'source-manifest.json', 'build-provenance.json', 'dependency-inventory.json',
    'LICENSE', 'NOTICE.md', 'INSTALL.md', 'assets/config.xml', 'assets/users.xml',
    'assets/edge.config.yaml', 'assets/init-mongo.sh', 'PIPELINES.md',
} | RECOVERY_FILES
SERVICES = {'app', 'db', 'reference-mongo-init', 'ch-server',
            'otel-collector', 'otel-collector-edge', 'clicksec-preview-runner'}
PORTS = {'api': ('app', 8000), 'app': ('app', 8080),
         'ingest': ('otel-collector', 4318), 'grpc': ('otel-collector', 4317),
         'health': ('otel-collector', 13133), 'metrics': ('otel-collector', 8888),
         'fluent': ('otel-collector', 24225), 'edge': ('otel-collector-edge', 4318),
         'syslog': ('otel-collector-edge', 5514), 'ch': ('ch-server', 8123)}
ID = re.compile(r'sha256:[0-9a-f]{64}\Z')
PROJECT = re.compile(r'clicksec-[a-z0-9][a-z0-9-]{0,63}\Z')
RELEASE_SCOPES = {'single-node-collection': '0.2.0-dev.3',
                  'single-node-fleet-v03': '0.3.0-dev.1',
                  'single-node-detection-v03': '0.3.0-dev.2',
                  'single-node-case-v03': '0.3.0-dev.4'}


def supported_release(manifest):
    profile = manifest.get('profile')
    version = manifest.get('release', {}).get('version')
    return (profile in RELEASE_SCOPES and
            (version == RELEASE_SCOPES[profile] or
             (profile == 'single-node-case-v03' and version == '0.3.0-dev.5')))


def evaluation_limits(service):
    """The dev.5 seven-service trial fits below 3 CPUs and 6 GiB total."""
    preview = service == 'clicksec-preview-runner'
    memory = (256 if preview else 896) * 1024**2
    return {'init': True, 'cpus': 0.4, 'mem_limit': memory,
            'memswap_limit': memory, 'pids_limit': 64 if preview else 512,
            'restart': 'no'}
MOUNTS = {'/etc/clickhouse-server/config.xml': 'assets/config.xml',
          '/etc/clickhouse-server/users.xml': 'assets/users.xml',
          '/etc/otelcol-contrib/edge.config.yaml': 'assets/edge.config.yaml',
          '/opt/clicksec/init-reference-mongo-replica-set.sh': 'assets/init-mongo.sh'}
VOLUMES = {'ref_db_data', 'ref_ch_data', 'ref_ch_logs', 'ref_pipeline_keys',
           'ref_db_config', 'ref_mongo_init_data', 'ref_mongo_init_config',
           'ref_otel_gateway_queues', 'ref_otel_gateway_supervisor',
           'ref_otel_edge_queues', 'ref_otel_edge_supervisor'}
VOLUME_TARGETS = {'ref_db_data': '/data/db', 'ref_ch_data': '/var/lib/clickhouse',
                 'ref_db_config': '/data/configdb',
                 'ref_mongo_init_data': '/data/db',
                 'ref_mongo_init_config': '/data/configdb',
                 'ref_ch_logs': '/var/log/clickhouse-server',
                 'ref_pipeline_keys': '/var/lib/clicksec/keystore',
                 'ref_otel_gateway_queues': '/var/lib/clicksec/queues/gateway',
                 'ref_otel_edge_queues': '/var/lib/clicksec/queues/edge',
                 'ref_otel_gateway_supervisor': '/etc/otel/supervisor-data',
                 'ref_otel_edge_supervisor': '/etc/otel/supervisor-data'}
VOLUME_OWNERS = {'ref_db_data': 'db', 'ref_db_config': 'db',
                 'ref_mongo_init_data': 'reference-mongo-init',
                 'ref_mongo_init_config': 'reference-mongo-init',
                 'ref_ch_data': 'ch-server', 'ref_ch_logs': 'ch-server',
                 'ref_pipeline_keys': 'app',
                 'ref_otel_gateway_queues': 'otel-collector',
                 'ref_otel_gateway_supervisor': 'otel-collector',
                 'ref_otel_edge_queues': 'otel-collector-edge',
                 'ref_otel_edge_supervisor': 'otel-collector-edge'}


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def verify_bundle(root, trusted_digest):
    if not re.fullmatch(r'[0-9a-f]{64}', trusted_digest or ''):
        raise ValueError('out-of-band SHA256SUMS digest required')
    if root.is_symlink() or not root.is_dir():
        raise ValueError('bundle root must be a real directory')
    paths = list(root.rglob('*'))
    if any(path.is_symlink() for path in paths):
        raise ValueError('bundle symlinks forbidden')
    actual = {path.relative_to(root).as_posix() for path in paths if path.is_file()}
    if actual != FILES | {'SHA256SUMS'}:
        raise ValueError('bundle file set differs from installation contract')
    for asset in MOUNTS.values():
        if (root / asset).stat().st_mode & 0o777 != 0o644:
            raise ValueError('public container asset must have mode 0644')
    checksum_file = root / 'SHA256SUMS'
    if sha256(checksum_file) != trusted_digest:
        raise ValueError('out-of-band checksum digest mismatch')
    names = set()
    for line in checksum_file.read_text().splitlines():
        match = re.fullmatch(r'([0-9a-f]{64})  ([A-Za-z0-9_.\-/]+)', line)
        if not match or match[2] not in FILES or match[2] in names:
            raise ValueError('invalid checksum entry')
        names.add(match[2])
        if sha256(root / match[2]) != match[1]:
            raise ValueError('bundle checksum mismatch')
    if names != FILES:
        raise ValueError('checksum coverage incomplete')
    manifest = json.loads((root / 'manifest.json').read_text())
    if (not supported_release(manifest) or
            manifest.get('platform') != 'linux/amd64' or
            set(manifest.get('services', {})) != SERVICES):
        raise ValueError('unsupported release profile')
    return manifest


def clean_environment():
    # Docker's default local context is deliberate; no caller config or dotenv.
    return {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/nonexistent',
            'DOCKER_CONFIG': '/nonexistent'}


def run(arguments):
    result = subprocess.run(arguments, env=clean_environment(),
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        raise RuntimeError('local operation failed: ' + arguments[0])
    return result.stdout



def runner_restrictions():
    return {'entrypoint': ['node', '/app/packages/api/build/previewRunner.js'],
            'user': '1000:1000', 'init': True, 'read_only': True,
            'cap_drop': ['ALL'], 'security_opt': ['no-new-privileges:true'],
            'pids_limit': 64, 'mem_limit': '256m', 'cpus': 0.5,
            'stop_grace_period': '2s', 'healthcheck': {'disable': True},
            'tmpfs': ['/run/clicksec-preview:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000']}


def validate_compose(compose, manifest, root, installation=None):
    bounded = manifest.get('release', {}).get('version') == '0.3.0-dev.5'
    if set(compose) != {'services', 'networks', 'volumes'}:
        raise ValueError('unexpected Compose root properties')
    if set(compose['services']) != SERVICES or compose['volumes'] != {name: {} for name in VOLUMES}:
        raise ValueError('unsupported Compose service or volume set')
    if compose['networks'] != {'internal': {}, 'preview': {'internal': True}}:
        raise ValueError('unsupported network configuration')
    allowed = {'image', 'platform', 'pull_policy', 'restart', 'command',
               'environment', 'depends_on', 'healthcheck', 'networks', 'volumes',
               'ports', 'labels', 'entrypoint', 'user', 'init', 'read_only', 'cap_drop',
               'security_opt', 'pids_limit', 'mem_limit', 'cpus', 'stop_grace_period', 'tmpfs'}
    if bounded:
        allowed.add('memswap_limit')
    mapping = {reference: item['id'] for item in manifest['images']
               for reference in item['references']}
    seen_volumes = set()
    seen_mounts = set()
    auth_owners = set()
    for service, definition in compose['services'].items():
        if set(definition) - allowed:
            raise ValueError('unsupported Compose service properties')
        if (definition.get('image') != mapping[manifest['services'][service]] or
                not ID.fullmatch(definition['image']) or
                definition.get('platform') != 'linux/amd64' or
                definition.get('pull_policy') != 'never' or
                definition.get('networks') != (['preview'] if service == 'clicksec-preview-runner' else ['internal', 'preview'] if service == 'app' else ['internal'])):
            raise ValueError('runtime image or network differs from manifest')
        if service == 'clicksec-preview-runner':
            required = runner_restrictions()
            if bounded:
                required.update(evaluation_limits(service))
            if any(definition.get(k) != v for k, v in required.items()) or definition.get('ports'):
                raise ValueError('preview runner restrictions changed')
        elif set(definition) & ({'entrypoint', 'user', 'init', 'read_only', 'cap_drop', 'security_opt', 'pids_limit', 'mem_limit', 'cpus', 'stop_grace_period', 'tmpfs'} -
                               (set(evaluation_limits(service)) if bounded else set())):
            raise ValueError('unexpected service execution override')
        if bounded and any(definition.get(k) != v for k, v in evaluation_limits(service).items()):
            raise ValueError('evaluation resource budget changed')
        for mount in definition.get('volumes', []):
            if not isinstance(mount, dict):
                raise ValueError('explicit mount configuration required')
            if mount['type'] == 'bind':
                if mount.get('target') == '/run/secrets/clicksec_preview_runner_auth':
                    expected = str(installation / 'preview-runner-auth') if installation else '@installation/preview-runner-auth'
                    if service not in {'app', 'clicksec-preview-runner'} or service in auth_owners or mount.get('source') != expected or mount.get('read_only') is not True:
                        raise ValueError('unsafe preview authentication mount')
                    auth_owners.add(service)
                    continue
                asset = MOUNTS.get(mount['target'])
                expected = str(root / asset) if installation and asset else asset
                if mount.get('source') != expected or mount.get('read_only') is not True:
                    raise ValueError('unsafe public asset mount')
                seen_mounts.add(asset)
            elif mount['type'] == 'volume':
                source = mount.get('source')
                if (VOLUME_TARGETS.get(source) != mount.get('target') or
                        VOLUME_OWNERS.get(source) != service or
                        source in seen_volumes or mount.get('read_only', False) is not False):
                    raise ValueError('unsafe state mount')
                seen_volumes.add(mount['source'])
            else:
                raise ValueError('unsafe mount type')
        for port in definition.get('ports', []):
            if port.get('host_ip') != '127.0.0.1':
                raise ValueError('non-loopback published port')
    env = compose['services']['app'].get('environment', {})
    profile = manifest.get('profile')
    if (not supported_release(manifest) or
            env.get('CLICKSEC_FLEET_CONFIG_ENABLED', 'false') !=
            ('true' if profile in {'single-node-fleet-v03', 'single-node-detection-v03', 'single-node-case-v03'} else 'false') or
            env.get('CLICKSEC_DETECTION_HISTORY_ENABLED', 'false') !=
            ('true' if profile in {'single-node-detection-v03', 'single-node-case-v03'} else 'false') or
            env.get('CLICKSEC_CASE_FINDINGS_ENABLED', 'false') !=
            ('true' if profile == 'single-node-case-v03' else 'false')):
        raise ValueError('fleet capability differs from the versioned installation scope')
    if env.get('CLICKSEC_SUPPORTED_PROFILE') != 'single-node' or env.get('CLICKSEC_EVALUATION_PREVIEW') != 'true' or env.get('CLICKSEC_COLLECTION_ENABLED') != 'true':
        raise ValueError('protected evaluation profile required')
    ch_env = compose['services']['ch-server'].get('environment', {})
    if ch_env.get('CLICKHOUSE_SKIP_USER_SETUP') != '1' or 'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT' in ch_env:
        raise ValueError('ClickHouse startup must preserve restricted user definitions')
    if auth_owners != {'app', 'clicksec-preview-runner'}:
        raise ValueError('preview authentication mounts missing')
    if seen_volumes != VOLUMES or seen_mounts != set(MOUNTS.values()):
        raise ValueError('required state or public assets missing')


def compose_command(target, state, *arguments):
    return ['docker', 'compose', '--env-file', '/dev/null', '-p', state['project'],
            '-f', str(target / 'deployment.compose.json'), *arguments]


def write_private(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    with temporary.open('x') as stream:
        json.dump(value, stream, indent=2)
        stream.write('\n')
    temporary.chmod(0o600)
    temporary.replace(path)


def choose_ports(selected):
    if set(selected) - set(PORTS):
        raise ValueError('unsupported port name')
    reserved = []
    result = {}
    try:
        for name in PORTS:
            value = selected.get(name, 0)
            if not isinstance(value, int) or not 0 <= value <= 65535:
                raise ValueError('invalid port')
            sock = socket.socket()
            sock.bind(('127.0.0.1', value))
            reserved.append(sock)
            result[name] = sock.getsockname()[1]
    finally:
        for sock in reserved:
            sock.close()
    return result


def init(root, target, manifest, trusted_digest, project, ports, external_scheduler=False):
    if not PROJECT.fullmatch(project):
        raise ValueError('dedicated clicksec project name required')
    if target.exists():
        raise ValueError('installation target must be new')
    existing = run(['docker', 'ps', '-aq', '--filter',
                    'label=com.docker.compose.project=' + project])
    volumes = run(['docker', 'volume', 'ls', '-q', '--filter',
                   'label=com.docker.compose.project=' + project])
    networks = run(['docker', 'network', 'ls', '-q', '--filter',
                    'label=com.docker.compose.project=' + project])
    if existing.strip() or volumes.strip() or networks.strip():
        raise ValueError('project already owns Docker resources')
    definition = json.loads((root / 'compose.json').read_text())
    # Public template mount paths become artifact-confined absolute paths.
    for service in definition['services'].values():
        for mount in service.get('volumes', []):
            if mount['type'] == 'bind':
                mount['source'] = str(target / 'preview-runner-auth') if mount['source'] == '@installation/preview-runner-auth' else str(root / mount['source'])
    validate_compose(definition, manifest, root, target)
    selected = choose_ports(ports)
    for service in definition['services'].values():
        service['ports'] = []
    for name, (service, port) in PORTS.items():
        definition['services'][service]['ports'].append(
            {'target': port, 'published': str(selected[name]), 'host_ip': '127.0.0.1',
             'protocol': 'tcp'})
    app_env = definition['services']['app']['environment']
    app_env['EXPRESS_SESSION_SECRET'] = secrets.token_hex(32)
    bootstrap_password = secrets.token_hex(32)
    app_env['CLICKSEC_CORE_BOOTSTRAP_PASSWORD'] = bootstrap_password
    app_env['CLICKSEC_CORE_STORAGE_CONTRACT'] = 'single-node-hot-v1'
    definition['services']['ch-server']['environment']['CLICKSEC_CORE_BOOTSTRAP_PASSWORD_SHA256'] = hashlib.sha256(bootstrap_password.encode()).hexdigest()
    app_env['FRONTEND_URL'] = 'http://127.0.0.1:' + str(selected['app'])
    app_env['WEBHOOK_HOSTNAME_ALLOWLIST'] = project + '-http-alert'
    if external_scheduler:
        app_env['RUN_SCHEDULED_TASKS_EXTERNALLY'] = 'true'
    target.mkdir(parents=True, mode=0o700)
    if os.geteuid() not in (0, 1000):
        raise ValueError('evaluation installer requires user ID 1000 or root for its protected preview file')
    auth_path = target / 'preview-runner-auth'
    auth_token = secrets.token_urlsafe(48)
    auth_path.write_text(auth_token + '\n')
    if os.geteuid() == 0:
        os.chown(auth_path, 1000, 1000)
    auth_path.chmod(0o400)
    state = {'project': project, 'ports': selected, 'bundle': str(root),
             'checksumsSha256': trusted_digest, 'release': manifest['release'],
             'installationId': secrets.token_hex(16), 'enrolled': False,
             'previewAuthSha256': hashlib.sha256((auth_token + '\n').encode()).hexdigest()}
    app_env['CLICKSEC_INSTALLATION_ID'] = state['installationId']
    for service in definition['services'].values():
        service['labels'] = {'org.clicksec.installation': state['installationId']}
    write_private(target / 'deployment.compose.json', definition)
    write_private(target / 'installation.json', state)
    # The external bundle pin and complete checksum coverage were checked before loading.
    run(['docker', 'image', 'load', '--input', str(root / 'images.tar')])
    for image in manifest['images']:
        observed = json.loads(run(['docker', 'image', 'inspect', image['id']]))[0]
        if observed['Id'] != image['id'] or observed['Os'] != 'linux' or observed['Architecture'] != 'amd64':
            raise ValueError('loaded evaluation image identity differs')
    run(compose_command(target, state, 'up', '-d', '--no-build', '--pull', 'never',
                        'db', 'reference-mongo-init', 'ch-server', 'app', 'clicksec-preview-runner'))
    return state


def existing_state(root, target, manifest, trusted_digest):
    if target.is_symlink() or not target.is_dir():
        raise ValueError('installation target missing')
    for name in ('installation.json', 'deployment.compose.json'):
        if (target / name).is_symlink() or not (target / name).is_file():
            raise ValueError('installation state must be regular files')
    state = json.loads((target / 'installation.json').read_text())
    if (state['bundle'] != str(root) or state['checksumsSha256'] != trusted_digest or
            not PROJECT.fullmatch(state['project'])):
        raise ValueError('installation identity mismatch')
    definition = json.loads((target / 'deployment.compose.json').read_text())
    validate_compose(definition, manifest, root, target)
    auth_path = target / 'preview-runner-auth'
    if auth_path.is_symlink() or not auth_path.is_file() or auth_path.stat().st_mode & 0o777 != 0o400 or sha256(auth_path) != state.get('previewAuthSha256'):
        raise ValueError('original protected preview authentication changed')
    if not re.fullmatch(r'[0-9a-f]{32}', state.get('installationId', '')):
        raise ValueError('installation ownership identity missing')
    for service in definition['services'].values():
        if service.get('labels') != {'org.clicksec.installation': state['installationId']}:
            raise ValueError('installation ownership label mismatch')
    containers = run(['docker', 'ps', '-aq', '--filter',
                      'label=com.docker.compose.project=' + state['project']])
    for container in containers.decode().splitlines():
        if not re.fullmatch(r'[0-9a-f]{12,64}', container):
            raise ValueError('invalid owned container identity')
        owner = run(['docker', 'inspect', '--format',
                     '{{index .Config.Labels "org.clicksec.installation"}}', container])
        if owner.decode().strip() != state['installationId']:
            raise ValueError('project contains a container from another installation')
    return state, definition


class EnrollmentError(ValueError):
    """Fixed, secret-free enrollment guidance safe for the command line."""


def enroll(root, target, manifest, trusted_digest, credentials):
    state, definition = existing_state(root, target, manifest, trusted_digest)
    if not isinstance(credentials, dict) or set(credentials) - {'teamApiKey', 'gateway', 'edge', 'webhookHostnameAllowlist'} or not {'teamApiKey', 'gateway', 'edge'} <= set(credentials):
        raise EnrollmentError('stdin must contain teamApiKey, gateway and edge objects; see the enrollment JSON example')
    key = credentials['teamApiKey']
    if not isinstance(key, str) or not 16 <= len(key) <= 512 or not key.isascii() or any(c.isspace() for c in key):
        raise EnrollmentError('teamApiKey must be the generated team ingestion key without whitespace')
    for role, service in (('gateway', 'otel-collector'), ('edge', 'otel-collector-edge')):
        item = credentials[role]
        if not isinstance(item, dict) or set(item) != {'instanceUid', 'token'} or not isinstance(item['instanceUid'], str) or not re.fullmatch(r'[0-9a-f]{32}', item['instanceUid']):
            raise EnrollmentError('each role needs an instanceUid of 32 lowercase hexadecimal characters and a token')
        token = item['token']
        if not isinstance(token, str) or not 16 <= len(token) <= 512 or not token.isascii() or any(c.isspace() for c in token):
            raise EnrollmentError('each role needs its generated enrollment token or supported enrolled-agent credential without whitespace')
        env = definition['services'][service]['environment']
        stored_uid = env.get('OPAMP_AGENT_INSTANCE_ID', '')
        # The Compose file can be persisted before installation.json or Docker
        # succeeds. Preserve its staged identity even if enrolled is still false.
        if (state.get('enrolled') or stored_uid) and stored_uid != item['instanceUid']:
            raise EnrollmentError('collector instance IDs are already staged; retry with the original IDs and preserve supervisor and queue volumes')
        env['OPAMP_AGENT_INSTANCE_ID'] = item['instanceUid']
        env['OPAMP_AGENT_AUTH'] = token
        if role == 'edge':
            env['EDGE_INGESTION_API_KEY'] = key
    if credentials['gateway']['instanceUid'] == credentials['edge']['instanceUid']:
        raise EnrollmentError('gateway and edge must use different instance IDs and matching role-bound tokens')
    definition['services']['app']['environment']['HYPERDX_API_KEY'] = key
    webhook = credentials.get('webhookHostnameAllowlist')
    if webhook is not None:
        if not isinstance(webhook, str):
            raise EnrollmentError('webhookHostnameAllowlist must be localhost or a literal IP address')
        if webhook != 'localhost':
            try:
                ipaddress.ip_address(webhook)
            except ValueError:
                raise EnrollmentError('webhookHostnameAllowlist must be localhost or a literal IP address') from None
        definition['services']['app']['environment']['WEBHOOK_HOSTNAME_ALLOWLIST'] = webhook
    write_private(target / 'deployment.compose.json', definition)
    state['enrolled'] = True
    write_private(target / 'installation.json', state)
    run(compose_command(target, state, 'up', '-d', '--no-build', '--pull', 'never',
                        'app', 'otel-collector', 'otel-collector-edge'))
    return state


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['verify', 'init', 'enroll', 'up', 'down'])
    parser.add_argument('bundle', type=Path)
    parser.add_argument('target', type=Path, nargs='?')
    parser.add_argument('--checksums-sha256', required=True)
    parser.add_argument('--project')
    parser.add_argument('--ports-json', default='{}')
    parser.add_argument('--external-scheduler', action='store_true')
    args = parser.parse_args()
    root = args.bundle.absolute()
    manifest = verify_bundle(root, args.checksums_sha256)
    if args.operation == 'verify':
        state = {'release': manifest['release'], 'verified': True}
    else:
        if args.target is None:
            raise ValueError('installation target required')
        target = args.target.absolute()
        if args.operation == 'init':
            state = init(root, target, manifest, args.checksums_sha256,
                         args.project or 'clicksec-' + secrets.token_hex(8),
                         json.loads(args.ports_json), args.external_scheduler)
        elif args.operation == 'enroll':
            data = sys.stdin.read(16385)
            if len(data) > 16384:
                raise ValueError('enrollment stdin too large')
            state = enroll(root, target, manifest, args.checksums_sha256, json.loads(data))
        else:
            state, _ = existing_state(root, target, manifest, args.checksums_sha256)
            command = ['down'] if args.operation == 'down' else ['up', '-d', '--no-build', '--pull', 'never']
            if args.operation == 'up' and not state['enrolled']:
                command += ['db', 'reference-mongo-init', 'ch-server', 'app', 'clicksec-preview-runner']
            run(compose_command(target, state, *command))
    print(json.dumps({'status': 'passed', 'operation': args.operation, **state}))


if __name__ == '__main__':
    try:
        main()
    except EnrollmentError as error:
        print('Enrollment refused: ' + str(error) + '; private values withheld.', file=sys.stderr)
        sys.exit(1)
    except Exception:
        # Never emit subprocess stderr, compose values, input or exception payloads.
        print('Single-node installation operation failed; private values withheld.', file=sys.stderr)
        sys.exit(1)
