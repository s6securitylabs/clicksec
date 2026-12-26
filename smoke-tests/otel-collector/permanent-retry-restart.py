#!/usr/bin/env python3
"""Prove a permanent sink rejection is scheduled across a local hard restart."""
import argparse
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
docker = helpers['docker']
records = helpers['records']
attributes = helpers['attributes']


def wait_for(predicate, label, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.1)
    raise AssertionError(f'{label} did not arrive before the local deadline')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ['image', 'network', 'project', 'evidence', 'manifest']:
        parser.add_argument(f'--{key}', required=True)
    parser.add_argument('--old-image', required=True)
    args = parser.parse_args()
    for candidate in [args.image, args.old_image]:
        if not re.fullmatch(r'sha256:[a-f0-9]{64}', candidate):
            raise ValueError('Exact image SHA required')
        observed = docker('image', 'inspect', candidate, '--format', '{{.Id}}').stdout.decode().strip()
        if observed != candidate:
            raise ValueError('Image identity mismatch')
    image = args.image
    network = json.loads(docker('network', 'inspect', args.network).stdout)[0]
    if network.get('Labels', {}).get('com.docker.compose.project') != args.project:
        raise ValueError('Network ownership mismatch')
    root = Path(__file__).resolve().parents[2]
    manifest_bytes = Path(args.manifest).read_bytes()
    manifest = json.loads(manifest_bytes)
    for item in manifest['inputs']:
        source = (root / item['path']).resolve()
        if not source.is_relative_to(root) or hashlib.sha256(source.read_bytes()).hexdigest() != item['sha256']:
            raise ValueError('Image source manifest does not match worktree')
    parent = Path(args.evidence)
    if not parent.is_absolute() or not parent.is_dir():
        raise ValueError('Existing absolute evidence parent required')
    directory = Path(tempfile.mkdtemp(prefix='permanent-retry-', dir=parent))
    state = directory / 'state'
    state.mkdir()
    state.chmod(0o777)  # The owned Collector runs as a non-root UID.
    bridge = network['IPAM']['Config'][0]['Gateway']
    requests, lock = [], threading.Lock()

    class Sink(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get('Content-Length', '0'))
            if length > 1_000_000:
                self.send_error(413)
                return
            body = json.loads(self.rfile.read(length))
            received = records(body)
            with lock:
                status = 400 if not requests else 200
                requests.append({'at': time.monotonic(), 'status': status,
                                 'records': received})
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{}')

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer((bridge, 0), Sink)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    config = helpers['config'](f'http://{bridge}:{server.server_port}')
    config['connectors'] = {'clicksec_lifecycle/a': config['connectors']['clicksec_lifecycle/a']}
    config['connectors']['clicksec_lifecycle/a']['sinks'] = ['a1']
    config['exporters'] = {'otlp_http/a1': config['exporters']['otlp_http/a1']}
    config['service']['pipelines'] = {
        'logs/in-a': config['service']['pipelines']['logs/in-a'],
        'logs/out-a': {'receivers': ['clicksec_lifecycle/a'], 'exporters': ['otlp_http/a1']},
    }
    (directory / 'config.json').write_text(json.dumps(config))
    (directory / 'input.json').write_text(json.dumps(helpers['synthetic_input']()))
    owned = []
    proof = {'passed': False, 'image': image, 'oldImage': args.old_image,
             'sourceManifestSha256': hashlib.sha256(manifest_bytes).hexdigest(),
             'scope': 'owned local permanent HTTP rejection and same-state hard restart'}

    def create(candidate, wait_health=True):
        cid = docker('create', '--name', f'clicksec-permanent-retry-{uuid.uuid4()}',
                     '--label', f'clicksec.runtime.owner={args.project}',
                     '--network', args.network, '--pull', 'never', '--read-only',
                     '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                     '--tmpfs', '/tmp', '--entrypoint', '/otelcontribcol',
                     '--mount', f'type=bind,src={state},dst=/state',
                     '--mount', f'type=bind,src={directory / "config.json"},dst=/config.json,readonly',
                     '--mount', f'type=bind,src={directory / "input.json"},dst=/input.json,readonly',
                     candidate, '--config=/config.json').stdout.decode().strip()
        owned.append(cid)
        docker('start', cid)
        if wait_health:
            wait_for(lambda: docker('exec', cid, 'wget', '-qO-',
                                    'http://127.0.0.1:13133', check=False).returncode == 0,
                     'Collector health', 30)
        return cid

    try:
        first = create(image)
        sent = docker('exec', first, 'wget', '-qO-', '--header=Content-Type: application/json',
                      '--post-file=/input.json', 'http://127.0.0.1:4318/v1/logs', check=False)
        if sent.returncode:
            raise AssertionError('Collector rejected durable synthetic admission')
        wait_for(lambda: len(requests) >= 1, 'first permanent HTTP rejection', 30)
        time.sleep(3)
        with lock:
            before_restart = list(requests)
        if len(before_restart) != 1 or before_restart[0]['status'] != 400:
            raise AssertionError('Permanent rejection was retried before the durable delay')
        docker('kill', '--signal', 'SIGKILL', first)
        older = create(args.old_image, wait_health=False)
        wait_for(lambda: docker('inspect', older, '--format',
                                '{{.State.Running}}').stdout.strip() == b'false',
                 'older Collector state-version refusal', 15)
        old_exit = docker('inspect', older, '--format', '{{.State.ExitCode}}').stdout.decode().strip()
        if old_exit == '0':
            raise AssertionError('Older Collector accepted newer durable failure state')
        old_logs = docker('logs', older, check=False)
        (directory / 'old-collector.log').write_bytes(old_logs.stdout + old_logs.stderr)
        create(image)
        wait_for(lambda: time.monotonic() >= before_restart[0]['at'] + 45,
                 'pre-deadline observation', 50)
        with lock:
            if len(requests) != 1:
                raise AssertionError('Restart erased the permanent retry schedule')
        wait_for(lambda: len(requests) >= 2, 'scheduled retry after restart', 65)
        time.sleep(1)
        with lock:
            snapshot = list(requests)
        if len(snapshot) != 2 or snapshot[1]['status'] != 200:
            raise AssertionError('Scheduled retry did not recover once')
        if snapshot[1]['at'] - snapshot[0]['at'] < 55:
            raise AssertionError('Permanent retry occurred before the intended delay')
        original, recovered = snapshot[0]['records'], snapshot[1]['records']
        if len(original) != 1 or len(recovered) != 1:
            raise AssertionError('Unexpected physical event count')
        if attributes(original[0]).get('clicksec.event_id') != attributes(recovered[0]).get('clicksec.event_id') or original[0]['body'] != recovered[0]['body']:
            raise AssertionError('Scheduled recovery changed the durable event')
        proof.update(passed=True, attempts=2, oldImageExitCode=old_exit,
                     firstStatus=400, recoveryStatus=200,
                     delaySeconds=round(snapshot[1]['at'] - snapshot[0]['at'], 3),
                     eventId=attributes(recovered[0])['clicksec.event_id'])
    finally:
        for cid in owned:
            owner = docker('inspect', cid, '--format',
                           '{{index .Config.Labels "clicksec.runtime.owner"}}').stdout.decode().strip()
            if owner != args.project:
                raise ValueError('Refusing to remove an unowned container')
            docker('rm', '-f', cid)
        server.shutdown()
        server.server_close()
        (directory / ('proof.json' if proof['passed'] else 'FAILED.json')).write_text(
            json.dumps(proof, indent=2) + '\n')
        print(directory)


if __name__ == '__main__':
    main()
