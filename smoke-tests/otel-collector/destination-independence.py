#!/usr/bin/env python3
"""Pinned local per-destination acknowledgement, overflow and crash proof."""
import argparse
from collections import defaultdict
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import runpy
import tempfile
import threading
import time
import uuid

helpers = runpy.run_path(str(Path(__file__).with_name('identity-isolation.py')))
retry = runpy.run_path(str(Path(__file__).with_name('lifecycle-retry.py')))
docker, records, attributes = (helpers[k] for k in ['docker', 'records', 'attributes'])
wait_for = retry['wait_for']


def configuration(endpoint):
    config = helpers['config'](endpoint)
    connector = config['connectors']['clicksec_lifecycle/a']
    connector.update(max_pending_events=2, max_pending_bytes=10000,
                     sink_pipelines={'a1': 'logs/out-a1', 'a2': 'logs/out-a2'})
    config['connectors'] = {'clicksec_lifecycle/a': connector}
    config['exporters'] = {key: value for key, value in config['exporters'].items()
                           if key in ['otlp_http/a1', 'otlp_http/a2']}
    for exporter in config['exporters'].values():
        exporter.update(timeout='60s',
                        retry_on_failure={'enabled': True, 'initial_interval': '100ms',
                                          'max_interval': '200ms', 'max_elapsed_time': '300s'},
                        sending_queue={'enabled': True, 'wait_for_result': True,
                                       'num_consumers': 1, 'queue_size': 10})
    config['processors'] = {'transform/peer-proof': {
        'error_mode': 'propagate',
        'log_statements': [{'context': 'log', 'statements': [
            'set(log.attributes["peer.processing"], "applied")']}]}}
    config['service']['pipelines'] = {
        'logs/in-a': config['service']['pipelines']['logs/in-a'],
        **{f'logs/out-{sink}': {'receivers': ['clicksec_lifecycle/a'],
                              'processors': ['transform/peer-proof'],
                              'exporters': [f'otlp_http/{sink}']} for sink in ['a1', 'a2']}}
    return config


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ['image', 'network', 'project', 'evidence', 'artifact']:
        parser.add_argument(f'--{key}', required=True)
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
        raise ValueError('Artifact mismatch')
    repo = Path(__file__).resolve().parents[2]
    for item in artifact['source']['inputs']:
        source = (repo / item['path']).resolve()
        if not source.is_relative_to(repo) or hashlib.sha256(source.read_bytes()).hexdigest() != item['sha256']:
            raise ValueError('Source identity mismatch')
    parent = Path(args.evidence)
    if not parent.is_absolute() or not parent.is_dir():
        raise ValueError('Existing absolute evidence parent required')
    directory = Path(tempfile.mkdtemp(prefix='destination-peers-', dir=parent))
    state = directory / 'state'
    state.mkdir()
    state.chmod(0o777)
    lock, release = threading.Lock(), threading.Event()
    attempts, accepted = defaultdict(list), defaultdict(list)

    class Sink(BaseHTTPRequestHandler):
        def do_POST(self):
            size = int(self.headers.get('Content-Length', '0'))
            if size > 1_000_000:
                self.send_error(413)
                return
            incoming = records(json.loads(self.rfile.read(size)))
            key = (self.path.split('/')[1], incoming[0]['body']['stringValue'])
            with lock:
                attempts[key].append(incoming[0])
            if key[0] == 'a2':
                release.wait(120)
                if not release.is_set():
                    self.close_connection = True
                    return
            with lock:
                accepted[key].append(incoming[0])
            try:
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', '2')
                self.end_headers()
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
    keys = ['first', 'second', 'overflow']
    for key in keys:
        payload = helpers['synthetic_input']()
        records(payload)[0]['body']['stringValue'] = key
        (directory / f'{key}.json').write_text(json.dumps(payload))
        if key == 'first':
            reordered = json.loads(json.dumps(payload))
            records(reordered)[0]['attributes'].reverse()
            (directory / 'first-reordered.json').write_text(json.dumps(reordered))
    proof = {'passed': False, 'image': args.image, 'artifact': artifact,
             'scope': 'local Collector component; no production or supervisor receipt claim',
             'network': network['Id'], 'configSha256': hashlib.sha256(config_bytes).hexdigest(),
             'harnessSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
             'helperSha256': {name: hashlib.sha256(Path(__file__).with_name(name).read_bytes()).hexdigest()
                              for name in ['identity-isolation.py', 'lifecycle-retry.py']},
             'steps': []}
    cid = None

    def count(sink, key, successful=False):
        with lock:
            return len((accepted if successful else attempts)[(sink, key)])

    def healthy():
        return docker('exec', cid, 'wget', '-qO-', 'http://127.0.0.1:13133', check=False).returncode == 0

    def submit(key):
        result = docker('exec', cid, 'wget', '-S', '-O-', '--header=Content-Type: application/json',
                        f'--post-file=/{key}.json', 'http://127.0.0.1:4318/v1/logs', check=False)
        (directory / f'{key}-response.log').write_bytes(result.stdout + result.stderr)
        return result

    try:
        mounts = [arg for key in [*keys, 'first-reordered'] for arg in
                  ['--mount', f'type=bind,src={directory / (key + ".json")},dst=/{key}.json,readonly']]
        cid = docker('create', '--name', f'clicksec-peers-{uuid.uuid4()}',
                     '--label', f'clicksec.runtime.owner={args.project}', '--network', args.network,
                     '--pull', 'never', '--read-only', '--cap-drop', 'ALL',
                     '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp',
                     '--entrypoint', '/otelcontribcol', '--mount', f'type=bind,src={state},dst=/state',
                     '--mount', f'type=bind,src={directory / "config.json"},dst=/config.json,readonly',
                     *mounts, args.image, '--config=/config.json').stdout.decode().strip()
        proof['container'] = cid
        docker('start', cid)
        wait_for(healthy, 'initial health failed', 45)
        for key in ['first', 'second']:
            if submit(key).returncode:
                raise AssertionError('Durable admission failed')
            wait_for(lambda: count('a1', key, True) == 1, 'Blocked sink prevented healthy delivery')
        wait_for(lambda: count('a2', 'first') > 0, 'Blocked sink never attempted delivery')
        if submit('first-reordered').returncode:
            raise AssertionError('Equivalent reordered retry was refused')
        time.sleep(1)
        if count('a1', 'first', True) != 1 or count('a2', 'first') != 1:
            raise AssertionError('Reordered retry duplicated a pending destination obligation')
        if count('a2', 'second'):
            raise AssertionError('Fixture did not hold first remote acknowledgement')
        if submit('overflow').returncode == 0:
            raise AssertionError('Full raw queue accepted overflow')
        time.sleep(2)
        if count('a1', 'overflow') or count('a2', 'overflow'):
            raise AssertionError('Refused overflow reached a destination')
        proof['steps'].append('reordered pending retry shares one obligation; healthy peer progresses while other sink waits; full raw queue explicitly refuses overflow')
        docker('kill', '--signal', 'SIGKILL', cid)
        before = count('a2', 'first')
        docker('start', cid)
        wait_for(healthy, 'outage restart blocked health', 45)
        wait_for(lambda: count('a2', 'first') > before, 'Restart lost unacknowledged sink obligation')
        time.sleep(2)
        if any(count('a1', key, True) != 1 for key in ['first', 'second']):
            raise AssertionError('Crash restart repeated acknowledged healthy destination')
        proof['steps'].append('hard crash preserves per-sink receipts and raw obligations')
        release.set()
        wait_for(lambda: count('a2', 'second', True) == 1, 'Recovered peer did not drain both records')
        time.sleep(2)
        if submit('overflow').returncode:
            raise AssertionError('Queue capacity did not recover after all remote acknowledgements')
        wait_for(lambda: all(count(sink, 'overflow', True) == 1 for sink in ['a1', 'a2']),
                 'Previously refused input did not deliver after capacity recovery')
        time.sleep(2)
        before = {sink: {key: count(sink, key) for key in keys} for sink in ['a1', 'a2']}
        docker('restart', '--time', '10', cid)
        wait_for(healthy, 'post-ack restart failed', 45)
        time.sleep(3)
        if before != {sink: {key: count(sink, key) for key in keys} for sink in ['a1', 'a2']}:
            raise AssertionError('Terminal acknowledgement did not survive restart')
        with lock:
            stable = {}
            for key in keys:
                values = attempts[('a1', key)] + attempts[('a2', key)]
                if any(attributes(value).get('peer.processing') != 'applied' for value in values):
                    raise AssertionError('Per-destination processor did not execute')
                if any(value != values[0] for value in values):
                    raise AssertionError('Identity or payload changed across destinations/retries')
                stable[key] = attributes(values[0])['clicksec.event_id']
                if not re.fullmatch('[0-9a-f]{64}', stable[key]):
                    raise AssertionError('Missing canonical identity')
            proof.update(stableIDs=stable,
                         attempts={f'{s}/{k}': len(v) for (s, k), v in attempts.items()},
                         remoteAccepted={f'{s}/{k}': len(v) for (s, k), v in accepted.items()})
        proof['steps'].append('recovered peer drains exact raw IDs; capacity recovers; final restart repeats neither sink')
        proof['passed'] = True
    except Exception as error:
        proof['error'] = str(error)
    finally:
        release.set()
        try:
            if cid:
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
