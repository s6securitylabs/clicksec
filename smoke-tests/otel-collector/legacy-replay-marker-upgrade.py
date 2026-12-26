#!/usr/bin/env python3
"""Local old-raw upgrade proof for reserved lifecycle log metadata."""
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
attributes = helpers['attributes']
records = helpers['records']


def wait_for(predicate, label, seconds=45):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.1)
    raise AssertionError(f'{label} did not arrive before the local deadline')


def healthy(container):
    return docker('exec', container, 'wget', '-qO-',
                  'http://127.0.0.1:13133', check=False).returncode == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ['old-image', 'new-image', 'network', 'project', 'evidence', 'manifest']:
        parser.add_argument(f'--{key}', required=True)
    args = parser.parse_args()
    for image in [args.old_image, args.new_image]:
        if not re.fullmatch(r'sha256:[0-9a-f]{64}', image):
            raise ValueError('Exact image SHA required')
        observed = docker('image', 'inspect', image, '--format', '{{.Id}}').stdout.decode().strip()
        if observed != image:
            raise ValueError('Image identity mismatch')
    network = json.loads(docker('network', 'inspect', args.network).stdout)[0]
    if network.get('Labels', {}).get('com.docker.compose.project') != args.project:
        raise ValueError('Network ownership mismatch')
    repo = Path(__file__).resolve().parents[2]
    manifest = json.loads(Path(args.manifest).read_text())
    for item in manifest['inputs']:
        source = (repo / item['path']).resolve()
        if not source.is_relative_to(repo) or hashlib.sha256(source.read_bytes()).hexdigest() != item['sha256']:
            raise ValueError('New image source manifest does not match worktree')
    parent = Path(args.evidence)
    if not parent.is_absolute() or not parent.is_dir():
        raise ValueError('Existing absolute evidence parent required')
    directory = Path(tempfile.mkdtemp(prefix='legacy-marker-', dir=parent))
    state = directory / 'state'
    state.mkdir()
    state.chmod(0o777)  # The owned Collector runs as a non-root UID.
    bridge = network['IPAM']['Config'][0]['Gateway']
    first_entered, release_old = threading.Event(), threading.Event()
    old_observed, accepted, lock = [], [], threading.Lock()

    class Sink(BaseHTTPRequestHandler):
        def do_POST(self):
            size = int(self.headers.get('Content-Length', '0'))
            if size > 1_000_000:
                self.send_error(413)
                return
            body = json.loads(self.rfile.read(size))
            if not first_entered.is_set():
                with lock:
                    old_observed.extend(records(body))
                first_entered.set()
                release_old.wait(120)
                status = 503
            else:
                with lock:
                    accepted.extend(records(body))
                status = 200
            try:
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{}')
            except (BrokenPipeError, ConnectionResetError):
                pass

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer((bridge, 0), Sink)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    config = helpers['config'](f'http://{bridge}:{server.server_port}')
    config['connectors'] = {'clicksec_lifecycle/a': config['connectors']['clicksec_lifecycle/a']}
    config['connectors']['clicksec_lifecycle/a']['sinks'] = ['a1']
    config['exporters'] = {'otlp_http/a1': config['exporters']['otlp_http/a1']}
    config['exporters']['otlp_http/a1'].update(
        timeout='60s', retry_on_failure={'enabled': True, 'initial_interval': '1s',
                                        'max_interval': '2s', 'max_elapsed_time': '300s'})
    config['service']['pipelines'] = {
        'logs/in-a': config['service']['pipelines']['logs/in-a'],
        'logs/out-a': {'receivers': ['clicksec_lifecycle/a'], 'exporters': ['otlp_http/a1']},
    }
    config_bytes = json.dumps(config).encode()
    (directory / 'config.json').write_bytes(config_bytes)
    payload = helpers['synthetic_input']()
    raw_attributes = payload['resourceLogs'][0]['scopeLogs'][0]['logRecords'][0]['attributes']
    raw_attributes.append({'key': 'clicksec.replay_command_id',
                           'value': {'stringValue': 'second-caller-marker'}})
    for key, value in [('clicksec.event_id', 'second-caller-id'),
                       ('clicksec.event_id_version', 'caller-version'),
                       ('clicksec.team_id', 'second-foreign-team')]:
        raw_attributes.append({'key': key, 'value': {'stringValue': value}})
    (directory / 'input.json').write_text(json.dumps(payload))
    owned = []
    proof = {'passed': False, 'oldImage': args.old_image, 'newImage': args.new_image,
             'sourceManifestSha256': hashlib.sha256(Path(args.manifest).read_bytes()).hexdigest(),
             'configSha256': hashlib.sha256(config_bytes).hexdigest(),
             'scope': 'owned local old-image raw state and new-image recovery; no production route'}

    def create(image):
        cid = docker('create', '--name', f'clicksec-legacy-marker-{uuid.uuid4()}',
                     '--label', f'clicksec.runtime.owner={args.project}',
                     '--network', args.network, '--pull', 'never', '--read-only',
                     '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                     '--tmpfs', '/tmp', '--entrypoint', '/otelcontribcol',
                     '--mount', f'type=bind,src={state},dst=/state',
                     '--mount', f'type=bind,src={directory / "config.json"},dst=/config.json,readonly',
                     '--mount', f'type=bind,src={directory / "input.json"},dst=/input.json,readonly',
                     image, '--config=/config.json').stdout.decode().strip()
        owned.append(cid)
        docker('start', cid)
        wait_for(lambda: healthy(cid), 'owned Collector health')
        return cid

    try:
        old = create(args.old_image)
        result = docker('exec', old, 'wget', '-qO-', '--header=Content-Type: application/json',
                        '--post-file=/input.json', 'http://127.0.0.1:4318/v1/logs', check=False)
        if result.returncode:
            raise AssertionError('Old Collector refused synthetic admission')
        wait_for(first_entered.is_set, 'old exporter blocked at fixture')
        docker('kill', '--signal', 'SIGKILL', old)
        release_old.set()
        with lock:
            old_snapshot = list(old_observed)
        if len(old_snapshot) != 1:
            raise AssertionError('Old image forwarded an unexpected event count')
        old_attributes = attributes(old_snapshot[0])
        old_ids = [item['value'].get('stringValue', '') for item in old_snapshot[0]['attributes']
                   if item['key'] == 'clicksec.event_id']
        verified_old_ids = [value for value in old_ids if re.fullmatch(r'[a-f0-9]{64}', value)]
        old_id = verified_old_ids[0] if len(verified_old_ids) == 1 else ''
        old_markers = [item for item in old_snapshot[0]['attributes']
                       if item['key'] == 'clicksec.replay_command_id']
        if len(old_markers) != 2 or not old_id or 'second-caller-id' not in old_ids:
            raise AssertionError('Old image did not forward caller-owned reserved metadata')
        proof.update(oldForwardedMarkers=len(old_markers), oldEventId=old_id,
                     oldForwardedEventIds=old_ids)
        new = create(args.new_image)
        wait_for(lambda: len(accepted) >= 1, 'new image replayed old pending raw')
        time.sleep(1)
        with lock:
            snapshot = list(accepted)
        if len(snapshot) != 1:
            raise AssertionError('Unexpected new-image remote acceptance count')
        observed = attributes(snapshot[0])
        new_attributes = snapshot[0]['attributes']
        for key, expected in [('clicksec.event_id', old_id),
                              ('clicksec.event_id_version', 'clicksec.event-id.v1'),
                              ('clicksec.team_id', 'team-a')]:
            values = [item['value'].get('stringValue') for item in new_attributes
                      if item['key'] == key]
            if values != [expected]:
                raise AssertionError(f'New image delivered untrusted {key}: {values}')
        if any(item['key'] == 'clicksec.replay_command_id'
               for item in new_attributes):
            raise AssertionError('Old caller marker crossed the new delivery boundary')
        if observed.get('clicksec.event_id') != old_id:
            raise AssertionError('Old durable event identity changed during upgrade')
        if snapshot[0].get('body') != old_snapshot[0].get('body'):
            raise AssertionError('Old durable log body changed during upgrade')
        proof.update(passed=True, accepted=1, eventId=observed['clicksec.event_id'],
                     ordinaryAttribute=observed.get('service.instance.id'))
    finally:
        release_old.set()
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
