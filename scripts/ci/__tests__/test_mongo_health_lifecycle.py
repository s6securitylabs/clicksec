"""Source guard and opt-in, serial MongoDB health-check lifecycle proof."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[3]
IMAGE = 'clicksec-rc-finish/mongo:clicksec-offline-106179517d40b31b4b11f28009910e0aa2696b8945bb67b52dbc4233909602dd'


def command(*args, **kwargs):
    return subprocess.check_output(args, text=True, timeout=20, **kwargs)


def source_db():
    return json.loads(command('node', '-e',
        "console.log(JSON.stringify(require('yaml').parse(require('fs').readFileSync('docker-compose.reference.yml','utf8'), {logLevel:'silent'}).services.db))",
        cwd=ROOT))


class MongoHealthContract(unittest.TestCase):
    def test_health_check_has_a_reaper_and_no_intermediate_shell(self):
        db = source_db()
        self.assertTrue(db.get('init'), 'MongoDB must have an init process to reap orphaned health children')
        self.assertEqual(db['healthcheck']['test'][0], 'CMD', 'Docker must signal the health process directly')
        self.assertEqual(db['healthcheck']['test'][1], 'mongosh')


def probe(mode):
    project = os.environ['CLICKSEC_TEST_PROJECT']
    container = command('docker', 'ps', '-q', '--filter', 'label=com.docker.compose.project=' + project).strip()
    # Initialize only this synthetic fixture. The success mode uses the source
    # primary-readiness check without replacing its evaluation.
    deadline = time.monotonic() + 20
    while True:
        try:
            command('docker', 'exec', container, 'mongosh', '--quiet', '--eval',
                    'rs.initiate({_id:"clicksec-reference-rs",members:[{_id:0,host:"localhost:27017"}]})')
            break
        except subprocess.CalledProcessError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.5)
    samples = []
    for _ in range(8):
        time.sleep(2)
        rows = command('docker', 'top', container, '-eo', 'pid,ppid,stat,comm').splitlines()[1:]
        samples.append({'processes': len(rows), 'zombies': sum(row.split()[2].startswith('Z') for row in rows),
                        'healthChildren': sum('mongo' in row.split()[-1] and row.split()[-1] != 'mongod' for row in rows)})
    state = json.loads(command('docker', 'inspect', '--format', '{{json .State}}', container))
    health = state['Health']
    receipt = {'mode': mode, 'project': project, 'samples': samples, 'health': health, 'oomKilled': state['OOMKilled']}
    Path(os.environ['CLICKSEC_TEST_RUN_DIR'], 'mongo-samples.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps(receipt), flush=True)
    assert not state['OOMKilled'], 'an OOM invalidates this measurement'
    assert all(s['zombies'] == 0 for s in samples), 'health descendants must be reaped'
    assert max(s['healthChildren'] for s in samples) <= 1, 'health children must not overlap or grow'
    assert max(s['processes'] for s in samples) <= 4, 'total process count must remain bounded'
    if mode == 'success':
        assert health['Status'] == 'healthy', health
        assert all(row['ExitCode'] == 0 for row in health['Log']), health
    else:
        assert health['Status'] == 'unhealthy', health
        assert health['FailingStreak'] >= 5, health
        expected = -1 if mode == 'timeout' else 7
        assert all(row['ExitCode'] == expected for row in health['Log']), health


@unittest.skipUnless(os.environ.get('CLICKSEC_TEST_LIVE') == '1', 'requires explicit local Docker fixture opt-in')
class MongoHealthLifecycle(unittest.TestCase):
    def test_repeated_success_failure_and_timeout_do_not_accumulate_children(self):
        db = source_db()
        with tempfile.TemporaryDirectory(prefix='clicksec-health-') as scratch:
            config = Path(scratch) / 'compose.json'
            evidence = Path(os.environ.get('CLICKSEC_TEST_EVIDENCE_DIR', str(Path(scratch) / 'evidence')))
            for mode in ['success', 'failure', 'timeout'] * 2:
                health = dict(db['healthcheck'])
                health.update(interval='1s', timeout='1s' if mode == 'timeout' else '3s', start_period='0s', retries=1)
                health['test'] = list(health['test'])
                if mode != 'success':
                    health['test'][-1] = 'sleep(10000); quit(0)' if mode == 'timeout' else 'quit(7)'
                config.write_text(json.dumps({'services': {'db': {
                    'image': IMAGE, 'init': db.get('init', False),
                    'command': [*db['command'], '--wiredTigerCacheSizeGB', '0.25'],
                    'cpus': 2, 'mem_limit': '1536m', 'pids_limit': 128,
                    'network_mode': 'none', 'tmpfs': ['/data/db', '/data/configdb'],
                    'healthcheck': health,
                }}}))
                result = subprocess.run(['python3', str(ROOT / 'scripts/test-environment.py'),
                    '-f', str(config), '--timeout', '60', '--', 'python3', str(Path(__file__).resolve()), '--probe', mode],
                    env={**os.environ, 'CLICKSEC_TEST_EVIDENCE_DIR': str(evidence)},
                    cwd=ROOT, capture_output=True, text=True, timeout=100)
                print(result.stdout, result.stderr, flush=True)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--probe']:
        probe(sys.argv[2])
    else:
        unittest.main()
