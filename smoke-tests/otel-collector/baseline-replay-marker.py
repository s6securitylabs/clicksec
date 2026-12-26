#!/usr/bin/env python3
"""Prove the reference baseline log transform removes caller replay metadata."""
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

import yaml

helpers = runpy.run_path(str(Path(__file__).with_name('identity-isolation.py')))
docker = helpers['docker']
records = helpers['records']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ['image', 'network', 'project', 'evidence']:
        parser.add_argument(f'--{key}', required=True)
    parser.add_argument('--manifest')
    args = parser.parse_args()
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', args.image):
        raise ValueError('Exact image SHA required')
    image = docker('image', 'inspect', args.image, '--format', '{{.Id}}').stdout.decode().strip()
    if image != args.image:
        raise ValueError('Image identity mismatch')
    network = json.loads(docker('network', 'inspect', args.network).stdout)[0]
    if network.get('Labels', {}).get('com.docker.compose.project') != args.project:
        raise ValueError('Network ownership mismatch')
    root = Path(__file__).resolve().parents[2]
    source = root / 'docker/otel-collector/config.yaml'
    source_bytes = source.read_bytes()
    baseline = yaml.safe_load(source_bytes)
    if 'transform' not in baseline['service']['pipelines']['logs/out-default']['processors']:
        raise ValueError('Reference ClickHouse log path does not use the baseline transform')
    if args.manifest:
        manifest = json.loads(Path(args.manifest).read_text())
        for item in manifest['inputs']:
            path = (root / item['path']).resolve()
            if not path.is_relative_to(root) or hashlib.sha256(path.read_bytes()).hexdigest() != item['sha256']:
                raise ValueError('Image source manifest does not match worktree')
    parent = Path(args.evidence)
    if not parent.is_absolute() or not parent.is_dir():
        raise ValueError('Existing absolute evidence parent required')
    directory = Path(tempfile.mkdtemp(prefix='baseline-marker-', dir=parent))
    received, lock = [], threading.Lock()
    bridge = network['IPAM']['Config'][0]['Gateway']

    class Sink(BaseHTTPRequestHandler):
        def do_POST(self):
            size = int(self.headers.get('Content-Length', '0'))
            if size > 1_000_000:
                self.send_error(413)
                return
            body = json.loads(self.rfile.read(size))
            with lock:
                received.extend(records(body))
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{}')

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer((bridge, 0), Sink)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    config = {
        'receivers': {'otlp/input': {'protocols': {'http': {'endpoint': '127.0.0.1:4318'}}}},
        'processors': {'transform': baseline['processors']['transform']},
        'exporters': {'otlp_http/proof': {
            'endpoint': f'http://{bridge}:{server.server_port}',
            'encoding': 'json', 'compression': 'none', 'timeout': '5s',
            'sending_queue': {'enabled': False},
            'retry_on_failure': {'enabled': False}}},
        'extensions': {'health_check': {'endpoint': '127.0.0.1:13133'}},
        'service': {'extensions': ['health_check'], 'pipelines': {'logs': {
            'receivers': ['otlp/input'], 'processors': ['transform'],
            'exporters': ['otlp_http/proof']}}},
    }
    config_bytes = json.dumps(config).encode()
    (directory / 'config.json').write_bytes(config_bytes)
    payload = {'resourceLogs': [{'scopeLogs': [{'logRecords': [{
        'timeUnixNano': '1700000000000000000',
        'body': {'stringValue': '{"message":"ordinary","clicksec.replay_command_id":"from-body"}'},
        'attributes': [
            {'key': 'clicksec.replay_command_id', 'value': {'stringValue': 'caller-one'}},
            {'key': 'clicksec.replay_command_id', 'value': {'stringValue': 'caller-two'}},
            {'key': 'user.note', 'value': {'stringValue': 'preserved'}},
        ],
    }]}]}]}
    (directory / 'input.json').write_text(json.dumps(payload))
    cid = None
    proof = {'passed': False, 'image': image,
             'baselineConfigSha256': hashlib.sha256(source_bytes).hexdigest(),
             'effectiveConfigSha256': hashlib.sha256(config_bytes).hexdigest(),
             'scope': 'owned local baseline transform execution; no production route'}
    try:
        cid = docker('create', '--name', f'clicksec-baseline-marker-{uuid.uuid4()}',
                     '--label', f'clicksec.runtime.owner={args.project}',
                     '--network', args.network, '--pull', 'never', '--read-only',
                     '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                     '--tmpfs', '/tmp', '--entrypoint', '/otelcontribcol',
                     '--mount', f'type=bind,src={directory / "config.json"},dst=/config.json,readonly',
                     '--mount', f'type=bind,src={directory / "input.json"},dst=/input.json,readonly',
                     image, '--config=/config.json').stdout.decode().strip()
        docker('start', cid)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            if docker('exec', cid, 'wget', '-qO-', 'http://127.0.0.1:13133',
                      check=False).returncode == 0:
                break
            if docker('inspect', cid, '--format', '{{.State.Running}}').stdout.strip() != b'true':
                raise RuntimeError('Collector exited during startup')
            time.sleep(0.2)
        else:
            raise AssertionError('Collector health deadline exceeded')
        sent = docker('exec', cid, 'wget', '-qO-', '--header=Content-Type: application/json',
                      '--post-file=/input.json', 'http://127.0.0.1:4318/v1/logs', check=False)
        if sent.returncode:
            raise AssertionError('Collector rejected synthetic log')
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not received:
            time.sleep(0.05)
        with lock:
            snapshot = list(received)
        if len(snapshot) != 1:
            raise AssertionError('Reference transform did not deliver one log')
        keys = [item['key'] for item in snapshot[0]['attributes']]
        if 'clicksec.replay_command_id' in keys:
            raise AssertionError('Caller replay marker survived baseline transform')
        if 'user.note' not in keys or 'message' not in keys:
            raise AssertionError('Ordinary log metadata changed')
        proof.update(passed=True, delivered=1, ordinaryKeys=['user.note', 'message'])
    finally:
        if cid:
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
