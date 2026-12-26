"""Opt-in serial proof against a real Docker daemon and systemd user manager."""
import json
import os
from pathlib import Path
import signal
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[3]
RUNNER = ROOT / 'scripts/test-environment.py'


def output(*args):
    return subprocess.check_output(args, text=True, timeout=15).strip()


@unittest.skipUnless(os.environ.get('CLICKSEC_TEST_LIVE') == '1', 'requires explicit local fixture opt-in')
class RealLifecycle(unittest.TestCase):
    def test_interrupted_daemon_accepted_gate_is_reconciled(self):
        with tempfile.TemporaryDirectory(prefix='clicksec-gate-') as scratch:
            scratch = Path(scratch)
            config = scratch / 'compose.json'
            config.write_text(json.dumps({'services': {'fixture': {
                'image': 'alpine:3.23', 'network_mode': 'none', 'cpus': 0.25,
                'mem_limit': '32m', 'pids_limit': 32}}}))
            binary = shutil.which('docker')
            adapter = scratch / 'docker'
            adapter.write_text('''#!/usr/bin/env python3
import os,pathlib,subprocess,sys,time
binary = ''' + repr(binary) + '''
if sys.argv[1:2] == ['create']:
    result = subprocess.run([binary,*sys.argv[1:]],capture_output=True,text=True,check=True)
    pathlib.Path(os.environ['GATE_READY']).write_text(result.stdout.strip())
    time.sleep(60)  # daemon accepted creation; withhold the CLI acknowledgement
    print(result.stdout)
else:
    os.execv(binary,[binary,*sys.argv[1:]])
''')
            adapter.chmod(0o755)
            evidence = Path(os.environ.get('CLICKSEC_TEST_EVIDENCE_DIR', str(scratch / 'evidence')))
            for case, code in [('interrupt', 130), ('terminate', 143), ('timeout', 124)]:
                ready = scratch / (case + '.ready')
                env = {**os.environ, 'PATH': str(scratch) + ':' + os.environ['PATH'],
                       'GATE_READY': str(ready), 'CLICKSEC_TEST_EVIDENCE_DIR': str(evidence)}
                proc = subprocess.Popen(['python3', str(RUNNER), '-f', str(config),
                    '--timeout', '3' if case == 'timeout' else '20', '--', 'true'],
                    cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                try:
                    deadline = time.monotonic() + 10
                    while not ready.exists() and proc.poll() is None and time.monotonic() < deadline:
                        time.sleep(0.1)
                    self.assertTrue(ready.exists(), 'daemon did not create the synthetic gate')
                    gate = ready.read_text()
                    project = output(binary, 'inspect', '--format', '{{ index .Config.Labels "io.clicksec.test.owner" }}', gate)
                    if case == 'interrupt':
                        proc.send_signal(signal.SIGINT)
                    elif case == 'terminate':
                        proc.terminate()
                    log, _ = proc.communicate(timeout=20)
                    self.assertEqual(proc.returncode, code, log)
                    result = json.loads((evidence / project / 'result.json').read_text())
                    self.assertEqual(result['admissionContainer'], gate)
                    self.assertEqual(result['cleanupErrors'], [])
                    self.assertEqual(output(binary, 'ps', '-aq', '--filter', 'name=^/clicksec-test-admission$'), '')
                    print(json.dumps({'uncertainCreate': case, 'result': result}), flush=True)
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.communicate(timeout=30)

    def test_repeat_success_failure_interrupt_timeout_and_admission(self):
        with tempfile.TemporaryDirectory(prefix='clicksec-repeat-') as scratch:
            scratch = Path(scratch)
            config = scratch / 'compose.json'
            config.write_text(json.dumps({'services': {'fixture': {
                'image': 'alpine:3.23', 'command': ['sleep', '300'], 'cpus': 0.25,
                'mem_limit': '32m', 'pids_limit': 32, 'volumes': ['data:/data'],
            }}, 'volumes': {'data': {}}, 'networks': {'default': {'internal': True, 'ipam': {'config': [{'subnet': os.environ.get('CLICKSEC_TEST_PROOF_SUBNET', '10.253.249.0/29')}]}}}}))
            evidence = Path(os.environ.get('CLICKSEC_TEST_EVIDENCE_DIR', str(scratch / 'evidence')))
            env = {**os.environ, 'CLICKSEC_TEST_EVIDENCE_DIR': str(evidence)}
            cases = ['success', 'failure', 'interrupt', 'terminate', 'timeout', 'admission', 'raw-docker-refused'] * 2
            for index, case in enumerate(cases):
                ready = scratch / ('ready-' + str(index) + '.json')
                script = '''import json, os, pathlib, subprocess, time, sys
child = subprocess.Popen(['sleep', '90'])
cgroup = pathlib.Path('/sys/fs/cgroup' + pathlib.Path('/proc/self/cgroup').read_text().strip().split('::')[1])
limits = {name: (cgroup / name).read_text().strip() for name in ['cpu.max','memory.max','pids.max']}
pathlib.Path(sys.argv[1]).write_text(json.dumps({'child':child.pid, 'project':os.environ['CLICKSEC_TEST_PROJECT'], 'limits':limits}))
time.sleep(float(sys.argv[2]))
if sys.argv[3] == '125':
    # Non-mutating even if the guard regresses. The managed CLI must refuse
    # every raw run, including the help form, before contacting the daemon.
    sys.exit(subprocess.run(['docker', 'run', '--help']).returncode)
sys.exit(int(sys.argv[3]))
'''
                sleeping = case not in ('success', 'failure', 'raw-docker-refused')
                args = ['python3', str(RUNNER), '-f', str(config), '--timeout', '8' if case == 'timeout' else '30', '--',
                        'python3', '-c', script, str(ready), '60' if sleeping else '0.5',
                        '23' if case == 'failure' else '125' if case == 'raw-docker-refused' else '0']
                proc = subprocess.Popen(args, cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                try:
                    deadline = time.monotonic() + 15
                    while not ready.exists() and proc.poll() is None and time.monotonic() < deadline:
                        time.sleep(0.1)
                    self.assertTrue(ready.exists(), 'test command did not start: ' + (proc.communicate(timeout=15)[0] if proc.poll() is not None else 'deadline'))
                    receipt = json.loads(ready.read_text())
                    project = receipt['project']
                    ids = output('docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=' + project).split()
                    self.assertEqual(len(ids), 1)
                    host = json.loads(output('docker', 'inspect', '--format', '{{json .HostConfig}}', ids[0]))
                    self.assertEqual(host['NanoCpus'], 250_000_000)
                    self.assertEqual(host['Memory'], 32 * 1024 ** 2)
                    self.assertEqual(host['PidsLimit'], 32)
                    self.assertTrue(host['Init'])
                    self.assertEqual(receipt['limits']['memory.max'], str(2 * 1024 ** 3))
                    quota, period = map(int, receipt['limits']['cpu.max'].split())
                    self.assertEqual(quota, period)
                    self.assertEqual(receipt['limits']['pids.max'], '512')
                    if case == 'admission':
                        denied = subprocess.run(['python3', str(RUNNER), '-f', str(config), '--', 'true'],
                            cwd=ROOT, env=env, capture_output=True, text=True, timeout=10)
                        self.assertNotEqual(denied.returncode, 0, denied.stdout)
                        self.assertEqual(output('docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=' + project).split(), ids)
                    if case in ('interrupt', 'admission'):
                        proc.send_signal(signal.SIGINT)
                    elif case == 'terminate':
                        proc.terminate()
                    log, _ = proc.communicate(timeout=30)
                    expected = {'success': 0, 'failure': 23, 'interrupt': 130, 'terminate': 143, 'timeout': 124, 'admission': 130, 'raw-docker-refused': 125}[case]
                    self.assertEqual(proc.returncode, expected, log)
                    result = json.loads((evidence / project / 'result.json').read_text())
                    self.assertEqual(result['cleanupErrors'], [], log)
                    for kind in (['ps', '-aq'], ['network', 'ls', '-q'], ['volume', 'ls', '-q']):
                        self.assertEqual(output('docker', *kind, '--filter', 'label=com.docker.compose.project=' + project), '')
                    self.assertFalse(Path('/proc/' + str(receipt['child'])).exists(), 'test descendant survived cleanup')
                    self.assertEqual(output('docker', 'ps', '-aq', '--filter', 'name=^/clicksec-test-admission$'), '')
                    print(json.dumps({'case': case, 'repetition': index // 7, 'result': result, 'observedHostLimits': receipt['limits'], 'containerLimits': {k: host[k] for k in ('NanoCpus', 'Memory', 'PidsLimit', 'Init')}}), flush=True)
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.communicate(timeout=40)


if __name__ == '__main__':
    unittest.main()
