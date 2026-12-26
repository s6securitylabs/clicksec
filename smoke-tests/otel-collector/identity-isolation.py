#!/usr/bin/env python3
"""Pinned Collector component proof; no production or control-plane claims.

Uses an existing explicitly owned Compose network, synthetic events and a
bridge-bound HTTP acknowledgement fixture. Retains files; removes only its
captured, ownership-checked container. No published ports or external traffic.
"""
import argparse
from collections import defaultdict
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
import uuid


def docker(*args, check=True):
    result = subprocess.run(['docker', *args], capture_output=True, timeout=40)
    if check and result.returncode:
        raise RuntimeError(f'Docker {args[0]} failed (details retained privately)')
    return result


def config(endpoint):
    exporters = {
        f'otlp_http/{sink}': {
            'endpoint': f'{endpoint}/{sink}', 'encoding': 'json',
            'compression': 'none', 'timeout': '5s',
            'sending_queue': {'enabled': False},
            'retry_on_failure': {'enabled': False},
        } for sink in ['a1', 'a2', 'b', 'raw']
    }
    connectors = {
        f'clicksec_lifecycle/{branch}': {
            'storage': 'file_storage/identity', 'team_id': f'team-{branch}',
            'pipeline_id': f'pipeline-{branch}', 'gateway_id': 'local-proof',
            'incarnation': 'identity-proof', 'revision': 1, 'sinks': sinks,
        } for branch, sinks in [('a', ['a1', 'a2']), ('b', ['b'])]
    }
    pipelines = {'logs/raw': {'receivers': ['otlp/input'],
                               'exporters': ['otlp_http/raw']}}
    for branch, sinks in [('a', ['a1', 'a2']), ('b', ['b'])]:
        connector = f'clicksec_lifecycle/{branch}'
        pipelines[f'logs/in-{branch}'] = {
            'receivers': ['otlp/input'], 'exporters': [connector]}
        pipelines[f'logs/out-{branch}'] = {
            'receivers': [connector],
            'exporters': [f'otlp_http/{sink}' for sink in sinks]}
    return {
        'extensions': {
            'file_storage/identity': {
                'directory': '/state/store', 'create_directory': True,
                'fsync': True, 'recreate': False},
            'opamp': {'server': {'ws': {
                'endpoint': 'ws://127.0.0.1:4320/v1/opamp'}}},
            'health_check': {'endpoint': '127.0.0.1:13133'},
        },
        'receivers': {'otlp/input': {'protocols': {'http': {
            'endpoint': '127.0.0.1:4318'}}}},
        'connectors': connectors, 'exporters': exporters,
        'service': {'extensions': ['file_storage/identity', 'opamp', 'health_check'],
                    'pipelines': pipelines, 'telemetry': {'logs': {'level': 'error'}}},
    }


def synthetic_input():
    return {'resourceLogs': [{'resource': {'attributes': [
        {'key': 'service.name', 'value': {'stringValue': 'identity-proof'}}]},
        'scopeLogs': [{'scope': {'name': 'local-proof'}, 'logRecords': [{
            'timeUnixNano': '1700000000000000000',
            'observedTimeUnixNano': '1700000000000000001',
            'body': {'stringValue': 'synthetic shared-input identity probe'},
            'attributes': [{'key': key, 'value': {'stringValue': value}}
                           for key, value in [
                               ('service.instance.id', 'source-a'),
                               ('clicksec.team_id', 'untrusted-team'),
                               ('clicksec.event_id', 'untrusted-id'),
                               ('clicksec.replay_command_id', 'caller-forged-replay-command')]],
        }]}]}]}


def records(request):
    return [record for resource in request['resourceLogs']
            for scope in resource['scopeLogs'] for record in scope['logRecords']]


def attributes(record):
    return {item['key']: item['value'].get('stringValue')
            for item in record['attributes']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ['image', 'network', 'project', 'evidence']:
        parser.add_argument(f'--{name}', required=True)
    parser.add_argument('--artifact', help='Exact local build identity JSON')
    args = parser.parse_args()
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', args.image):
        raise ValueError('Exact image SHA required')
    image_id = docker('image', 'inspect', args.image, '--format', '{{.Id}}').stdout.decode().strip()
    if image_id != args.image:
        raise ValueError('Image identity mismatch')
    network = json.loads(docker('network', 'inspect', args.network).stdout)[0]
    if network.get('Labels', {}).get('com.docker.compose.project') != args.project:
        raise ValueError('Network ownership mismatch')
    artifact = None
    if args.artifact:
        artifact = json.loads(Path(args.artifact).read_text())
        if artifact['image'] != image_id:
            raise ValueError('Artifact image mismatch')
        repo = Path(__file__).resolve().parents[2]
        for item in artifact['source']['inputs']:
            source = (repo / item['path']).resolve()
            if not source.is_relative_to(repo) or hashlib.sha256(source.read_bytes()).hexdigest() != item['sha256']:
                raise ValueError('Artifact source input mismatch')
    bridge = network['IPAM']['Config'][0]['Gateway']
    parent = Path(args.evidence)
    if not parent.is_absolute() or not parent.is_dir():
        raise ValueError('Existing absolute evidence parent required')
    directory = Path(tempfile.mkdtemp(prefix='identity-', dir=parent))
    state = directory / 'state'
    state.mkdir()
    state.chmod(0o777)  # Non-root container child beneath private 0700 parent.
    received, lock = defaultdict(list), threading.Lock()

    class Sink(BaseHTTPRequestHandler):
        def do_POST(self):
            size = int(self.headers.get('Content-Length', '0'))
            if size > 1_000_000:
                self.send_error(413)
                return
            request = json.loads(self.rfile.read(size))
            with lock:
                received[self.path].extend(records(request))
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', '2')
            self.end_headers()
            self.wfile.write(b'{}')

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer((bridge, 0), Sink)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    config_bytes = json.dumps(config(f'http://{bridge}:{server.server_port}')).encode()
    (directory / 'config.json').write_bytes(config_bytes)
    (directory / 'input.json').write_text(json.dumps(synthetic_input()))
    name = f'clicksec-identity-{uuid.uuid4()}'
    cid = None
    proof = {'image': image_id, 'network': network['Id'], 'project': args.project,
             'configSha256': hashlib.sha256(config_bytes).hexdigest(),
             'harnessSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
             'normalizedConfigSha256': hashlib.sha256(json.dumps(config('http://fixture.invalid:1')).encode()).hexdigest(),
             'artifact': artifact,
             'passed': False, 'scope': 'local component runtime; no promotion or production proof'}
    try:
        cid = docker('create', '--name', name, '--label', f'clicksec.runtime.owner={args.project}',
                     '--network', args.network, '--pull', 'never', '--read-only',
                     '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                     '--tmpfs', '/tmp', '--entrypoint', '/otelcontribcol',
                     '--mount', f'type=bind,src={state},dst=/state',
                     '--mount', f'type=bind,src={directory / "config.json"},dst=/config.json,readonly',
                     '--mount', f'type=bind,src={directory / "input.json"},dst=/input.json,readonly',
                     args.image, '--config=/config.json').stdout.decode().strip()
        proof['container'] = cid
        docker('start', cid)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            if docker('exec', cid, 'wget', '-qO-', 'http://127.0.0.1:13133', check=False).returncode == 0:
                break
            if docker('inspect', cid, '--format', '{{.State.Running}}').stdout.strip() != b'true':
                raise RuntimeError('Collector exited during startup')
            time.sleep(0.25)
        else:
            raise RuntimeError('Collector health deadline exceeded')
        for iteration in range(2):
            result = docker('exec', cid, 'wget', '-qO-', '--header=Content-Type: application/json',
                            '--post-file=/input.json', 'http://127.0.0.1:4318/v1/logs', check=False)
            if result.returncode:
                raise RuntimeError('Collector rejected shared-input request')
            # Ingress acknowledges durable admission. Observe asynchronous
            # physical delivery before checking identities or repeating input.
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                with lock:
                    complete = len(received) == 4 and all(len(value) == iteration + 1 for value in received.values())
                if complete:
                    break
                time.sleep(0.05)
            else:
                raise AssertionError('Admitted identity probe did not reach every physical sink')
            time.sleep(1)  # Allow the acknowledged terminal storage commit to finish.
        with lock:
            if set(received) != {f'/{sink}/v1/logs' for sink in ['a1', 'a2', 'b', 'raw']}:
                raise AssertionError('Missing physical acknowledgement destination')
            if any(len(value) != 2 for value in received.values()):
                raise AssertionError('Unexpected physical delivery count')
            ids = {}
            for sink in ['a1', 'a2', 'b', 'raw']:
                values = [attributes(record) for record in received[f'/{sink}/v1/logs']]
                expected_team = 'untrusted-team' if sink == 'raw' else f'team-{sink[0]}'
                if any(value['clicksec.team_id'] != expected_team for value in values):
                    raise AssertionError('Tenant attribution crossed branch boundary')
                if sink == 'raw':
                    if any(value.get('clicksec.replay_command_id') != 'caller-forged-replay-command' for value in values):
                        raise AssertionError('Managed branch mutated shared caller replay metadata')
                elif any('clicksec.replay_command_id' in value for value in values):
                    raise AssertionError('Untrusted ingress replay marker reached a managed destination')
                ids[sink] = values[0]['clicksec.event_id']
                if any(value['clicksec.event_id'] != ids[sink] for value in values):
                    raise AssertionError('Repeated input changed stable identity')
                if sink != 'raw' and (not re.fullmatch('[0-9a-f]{64}', ids[sink]) or
                                      any(v.get('clicksec.event_id_version') != 'clicksec.event-id.v1'
                                          for v in values)):
                    raise AssertionError('Canonical identity missing before fanout')
            if ids['raw'] != 'untrusted-id' or ids['a1'] != ids['a2'] or ids['a1'] == ids['b']:
                raise AssertionError('Shared input or branch identity was contaminated')
            proof.update(passed=True, deliveries={key: len(value) for key, value in received.items()},
                         stableIdentityBySink=ids)
    except Exception as error:
        proof['error'] = str(error)
    finally:
        cleanup_errors = []
        try:
            if cid is not None:
                owner = docker('inspect', cid, '--format', '{{index .Config.Labels "clicksec.runtime.owner"}}').stdout.decode().strip()
                if owner != args.project:
                    raise RuntimeError('Refusing cleanup after ownership mismatch')
                for operation in [('stop', '--time', '5', cid), ('logs', cid), ('rm', cid)]:
                    try:
                        result = docker(*operation, check=False)
                        if operation[0] == 'logs':
                            (directory / 'collector.log').write_bytes(result.stdout + result.stderr)
                        if result.returncode:
                            cleanup_errors.append(f'Docker {operation[0]} failed')
                    except Exception:
                        cleanup_errors.append(f'Docker {operation[0]} did not complete')
        except Exception:
            cleanup_errors.append('Container ownership could not be verified; retained for inspection')
        finally:
            try:
                server.shutdown()
                server.server_close()
                thread.join(timeout=5)
            except Exception:
                cleanup_errors.append('Fixture listener cleanup failed')
            if cleanup_errors:
                proof['passed'] = False
                proof['cleanupErrors'] = cleanup_errors
            (directory / 'proof.json').write_text(json.dumps(proof, indent=2) + '\n')
    print(json.dumps({'passed': proof['passed'], 'evidence': str(directory),
                      'error': proof.get('error')}))
    return 0 if proof['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
