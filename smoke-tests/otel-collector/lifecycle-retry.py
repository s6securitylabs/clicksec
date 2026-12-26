#!/usr/bin/env python3
"""Pinned local Collector raw-anchor retry proof with physical HTTP acknowledgements."""
import argparse
from collections import defaultdict
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import runpy
import socket
import tempfile
import threading
import time
import uuid

helpers = runpy.run_path(str(Path(__file__).with_name('identity-isolation.py')))
docker, records, attributes = (helpers[name] for name in ['docker', 'records', 'attributes'])


def configuration(endpoint):
    config = helpers['config'](endpoint)
    config['connectors'] = {'clicksec_lifecycle/a': config['connectors']['clicksec_lifecycle/a']}
    config['connectors']['clicksec_lifecycle/a']['sinks'] = ['a1']
    config['exporters'] = {'otlp_http/a1': config['exporters']['otlp_http/a1']}
    config['exporters']['otlp_http/a1']['retry_on_failure'] = {
        'enabled': True, 'initial_interval': '100ms', 'max_interval': '200ms',
        'max_elapsed_time': '1s'}
    config['service']['pipelines'] = {
        'logs/in-a': config['service']['pipelines']['logs/in-a'],
        'logs/out-a': {'receivers': ['clicksec_lifecycle/a'], 'exporters': ['otlp_http/a1']}}
    return config


def wait_for(predicate, description, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError(description)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ['image', 'network', 'project', 'evidence', 'artifact']:
        parser.add_argument(f'--{name}', required=True)
    args = parser.parse_args()
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', args.image):
        raise ValueError('Exact image SHA required')
    if docker('image', 'inspect', args.image, '--format', '{{.Id}}').stdout.decode().strip() != args.image:
        raise ValueError('Image identity mismatch')
    network = json.loads(docker('network', 'inspect', args.network).stdout)[0]
    if network.get('Labels', {}).get('com.docker.compose.project') != args.project:
        raise ValueError('Network ownership mismatch')
    artifact = json.loads(Path(args.artifact).read_text())
    if artifact['image'] != args.image:
        raise ValueError('Artifact image mismatch')
    repo = Path(__file__).resolve().parents[2]
    for item in artifact['source']['inputs']:
        source = (repo / item['path']).resolve()
        if not source.is_relative_to(repo) or hashlib.sha256(source.read_bytes()).hexdigest() != item['sha256']:
            raise ValueError('Artifact source input mismatch')
    parent = Path(args.evidence)
    if not parent.is_absolute() or not parent.is_dir():
        raise ValueError('Existing absolute evidence parent required')
    directory = Path(tempfile.mkdtemp(prefix='lifecycle-retry-', dir=parent))
    state = directory / 'state'
    state.mkdir()
    state.chmod(0o777)
    lock, release = threading.Lock(), threading.Event()
    mode = 'outage'
    attempts, accepted = defaultdict(list), defaultdict(list)

    class Sink(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get('Content-Length', '0'))
            if length > 1_000_000:
                self.send_error(413)
                return
            incoming = records(json.loads(self.rfile.read(length)))
            key = incoming[0]['body']['stringValue']
            with lock:
                current = mode
                attempts[key].append(incoming[0])
                if current != 'outage' and not (current == 'permanent' and key == 'permanent'):
                    accepted[key].append(incoming[0])
            if current == 'lost-ack':
                release.wait(30)
                self.close_connection = True
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                return
            self.send_response(503 if current == 'outage' else
                               400 if current == 'permanent' and key == 'permanent' else 200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', '2')
            self.end_headers()
            try:
                self.wfile.write(b'{}')
            except OSError:
                pass

        def log_message(self, *_):
            pass

    bridge = network['IPAM']['Config'][0]['Gateway']
    server = ThreadingHTTPServer((bridge, 0), Sink)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    config_bytes = json.dumps(configuration(f'http://{bridge}:{server.server_port}')).encode()
    (directory / 'config.json').write_bytes(config_bytes)
    (directory / 'config-initial.json').write_bytes(config_bytes)
    input_keys = ['outage', 'lost-ack', 'permanent', 'valid-after', 'slow-stop']
    for key in input_keys:
        payload = helpers['synthetic_input']()
        records(payload)[0]['body']['stringValue'] = key
        (directory / f'{key}.json').write_text(json.dumps(payload))
    proof = {'passed': False, 'scope': 'local component runtime; no production or supervisor receipt proof',
             'image': args.image, 'artifact': artifact, 'network': network['Id'],
             'configSha256': hashlib.sha256(config_bytes).hexdigest(),
             'normalizedConfigSha256': hashlib.sha256(json.dumps(configuration('http://fixture.invalid:1')).encode()).hexdigest(),
             'harnessSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
             'helperSha256': hashlib.sha256(Path(__file__).with_name('identity-isolation.py').read_bytes()).hexdigest(),
             'steps': []}
    cid = None

    def count(key, successful=False):
        with lock:
            return len((accepted if successful else attempts).get(key, []))

    def healthy():
        return docker('exec', cid, 'wget', '-qO-', 'http://127.0.0.1:13133', check=False).returncode == 0

    def submit(key):
        return docker('exec', cid, 'wget', '-qO-', '--header=Content-Type: application/json',
                      f'--post-file=/{key}.json', 'http://127.0.0.1:4318/v1/logs', check=False)

    try:
        input_mounts = [arg for key in input_keys for arg in
                        ['--mount', f'type=bind,src={directory / (key + ".json")},dst=/{key}.json,readonly']]
        cid = docker('create', '--name', f'clicksec-retry-{uuid.uuid4()}',
                     '--label', f'clicksec.runtime.owner={args.project}', '--network', args.network,
                     '--pull', 'never', '--read-only', '--cap-drop', 'ALL',
                     '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp',
                     '--entrypoint', '/otelcontribcol', '--mount', f'type=bind,src={state},dst=/state',
                     '--mount', f'type=bind,src={directory / "config.json"},dst=/config.json,readonly',
                     *input_mounts,
                     args.image, '--config=/config.json').stdout.decode().strip()
        proof['container'] = cid
        docker('start', cid)
        wait_for(healthy, 'initial health failed', 45)
        if submit('outage').returncode != 0:
            raise AssertionError('Durable raw admission failed during remote outage')
        wait_for(lambda: count('outage') > 0, 'Admitted event never attempted remote delivery')
        before = count('outage')
        time.sleep(4)  # Several exporter retry budgets; no additional ingestion.
        if count('outage') <= before or count('outage', True):
            raise AssertionError('Retry exhaustion lost or acknowledged the raw anchor')
        proof['steps'].append('autonomous retry after finite exporter exhaustion')
        for signal in ['graceful', 'SIGKILL']:
            if signal == 'graceful':
                docker('stop', '--time', '10', cid)
            else:
                docker('kill', '--signal', signal, cid)
            before = count('outage')
            docker('start', cid)
            wait_for(healthy, f'{signal} restart blocked by outage', 45)
            wait_for(lambda: count('outage') > before, f'{signal} restart lost payload')
            proof['steps'].append(f'{signal} outage restart resumes raw payload without new input')
        with lock:
            mode = 'healthy'
        wait_for(lambda: count('outage', True) == 1, 'remote recovery received no event')
        time.sleep(3)
        docker('restart', '--time', '10', cid)
        wait_for(healthy, 'post-ack restart failed', 45)
        time.sleep(3)
        if count('outage', True) != 1:
            raise AssertionError('Acknowledged anchor was redelivered after restart')
        proof['steps'].append('remote acknowledgement retires raw anchor durably')
        with lock:
            mode = 'lost-ack'
        send_thread = threading.Thread(target=submit, args=('lost-ack',), daemon=True)
        send_thread.start()
        wait_for(lambda: count('lost-ack', True) == 1, 'lost-ack destination received no payload')
        docker('kill', '--signal', 'SIGKILL', cid)
        release.set()
        send_thread.join(timeout=10)
        if send_thread.is_alive():
            raise AssertionError('Killed ingestion process did not return')
        with lock:
            mode = 'healthy'
        docker('start', cid)
        wait_for(healthy, 'lost-ack restart failed', 45)
        wait_for(lambda: count('lost-ack', True) == 2, 'lost remote ack did not replay')
        time.sleep(3)
        with lock:
            mode = 'permanent'
        if submit('permanent').returncode != 0:
            raise AssertionError('Durable raw admission failed before permanent remote rejection')
        wait_for(lambda: count('permanent') > 0, 'Permanent rejection probe never reached destination')
        submit('valid-after')
        wait_for(lambda: count('valid-after', True) == 1, 'Permanent rejection blocked later valid event')
        if count('permanent', True):
            raise AssertionError('Rejected payload was marked accepted')
        with lock:
            mode = 'healthy'
        wait_for(lambda: count('permanent', True) == 1, 'Rejected raw obligation was discarded')
        proof['steps'].append('permanent rejection retains raw obligation while later valid event delivers')
        docker('stop', '--time', '10', cid)
        slow_config = configuration(f'http://{bridge}:{server.server_port}')
        slow_exporter = slow_config['exporters']['otlp_http/a1']
        slow_exporter['timeout'] = '60s'
        slow_exporter['retry_on_failure']['max_elapsed_time'] = '300s'
        slow_exporter['sending_queue'] = {'enabled': True, 'wait_for_result': True,
                                          'num_consumers': 1, 'queue_size': 10}
        slow_bytes = json.dumps(slow_config).encode()
        (directory / 'config-queued.json').write_bytes(slow_bytes)
        (directory / 'config.json').write_bytes(slow_bytes)
        proof['queuedShutdownConfigSha256'] = hashlib.sha256(slow_bytes).hexdigest()
        docker('start', cid)
        wait_for(healthy, 'queued exporter startup failed', 45)
        release.clear()
        with lock:
            mode = 'lost-ack'
        send_thread = threading.Thread(target=submit, args=('slow-stop',), daemon=True)
        send_thread.start()
        wait_for(lambda: count('slow-stop', True) == 1, 'queued export never reached destination')
        started = time.monotonic()
        docker('stop', '--time', '10', cid)
        elapsed = time.monotonic() - started
        exit_code = int(docker('inspect', cid, '--format', '{{.State.ExitCode}}').stdout)
        proof['queuedShutdown'] = {'elapsedSeconds': elapsed, 'exitCode': exit_code,
                                    'exporterTimeoutSeconds': 60, 'retryBudgetSeconds': 300}
        release.set()
        send_thread.join(timeout=10)
        if exit_code != 0 or elapsed >= 8 or send_thread.is_alive():
            raise AssertionError('Queued long-budget export prevented graceful shutdown')
        with lock:
            mode = 'healthy'
        docker('start', cid)
        wait_for(healthy, 'queued shutdown recovery failed', 45)
        wait_for(lambda: count('slow-stop', True) == 2, 'queued shutdown lost unacknowledged raw event')
        time.sleep(3)
        proof['steps'].append('queued exporter with 300s retry budget cancels gracefully and replays raw anchor')
        with lock:
            if {key: len(value) for key, value in accepted.items()} != {
                    'outage': 1, 'lost-ack': 2, 'permanent': 1, 'valid-after': 1, 'slow-stop': 2}:
                raise AssertionError('Unexpected physical acceptance count after recovery')
            for key, values in attempts.items():
                if any(record != values[0] for record in values):
                    raise AssertionError('Retry changed canonical identity or raw payload')
                if not re.fullmatch('[0-9a-f]{64}', attributes(values[0])['clicksec.event_id']):
                    raise AssertionError('Stable identity missing')
            if len(accepted['lost-ack']) != 2:
                raise AssertionError('Lost-ack recovery did not settle')
            proof['attempts'] = {key: len(value) for key, value in attempts.items()}
            proof['remoteAccepted'] = {key: len(value) for key, value in accepted.items()}
            proof['stableIDs'] = {key: attributes(value[0])['clicksec.event_id'] for key, value in attempts.items()}
        proof['steps'].append('hard crash after remote accept before ack replays identical event then settles')
        proof['passed'] = True
    except Exception as error:
        proof['error'] = str(error)
    finally:
        release.set()
        try:
            if cid is not None:
                owner = docker('inspect', cid, '--format', '{{index .Config.Labels "clicksec.runtime.owner"}}').stdout.decode().strip()
                if owner != args.project:
                    raise RuntimeError('Cleanup ownership mismatch')
                docker('stop', '--time', '5', cid)
                result = docker('logs', cid)
                (directory / 'collector.log').write_bytes(result.stdout + result.stderr)
                docker('rm', cid)
        except Exception as error:
            proof.update(passed=False, cleanupError=str(error))
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
            (directory / 'proof.json').write_text(json.dumps(proof, indent=2) + '\n')
    print(json.dumps({'passed': proof['passed'], 'evidence': str(directory), 'error': proof.get('error')}))
    return 0 if proof['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
