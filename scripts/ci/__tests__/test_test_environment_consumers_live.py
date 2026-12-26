"""Opt-in proof of real E2E Mongo consumers inside the existing lifecycle."""
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time
import unittest

from test_mongo_health_lifecycle import IMAGE, source_db

ROOT = Path(__file__).resolve().parents[3]


@unittest.skipUnless(os.environ.get('CLICKSEC_TEST_LIVE') == '1', 'requires explicit synthetic fixture opt-in')
class MongoConsumers(unittest.TestCase):
    def test_actual_consumers_and_cleanup_on_success_failure_interrupt(self):
        with tempfile.TemporaryDirectory(prefix='clicksec-consumer-') as scratch:
            scratch = Path(scratch)
            config = scratch / 'compose.json'
            db = source_db()
            config.write_text(json.dumps({'services': {'db': {
                'image': IMAGE, 'init': db['init'],
                'command': [*db['command'], '--wiredTigerCacheSizeGB', '0.25'],
                'cpus': 2, 'mem_limit': '1536m', 'pids_limit': 128,
                'network_mode': 'none', 'tmpfs': ['/data/db', '/data/configdb'],
            }}}))
            base = Path(os.environ.get('CLICKSEC_TEST_EVIDENCE_DIR', str(scratch / 'evidence')))
            for mode, code in [('success', 0), ('failure', 23), ('interrupt', 130)]:
                evidence = base / mode
                proc = subprocess.Popen(['python3', str(ROOT / 'scripts/test-environment.py'),
                    '-f', str(config), '--timeout', '60', '--', 'node',
                    str(Path(__file__).parent / 'fixtures/e2e-mongo-consumer.cjs'), mode],
                    cwd=ROOT, env={**os.environ, 'CLICKSEC_TEST_EVIDENCE_DIR': str(evidence)},
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                try:
                    deadline = time.monotonic() + 50
                    receipts = []
                    while time.monotonic() < deadline:
                        receipts = list(evidence.glob('*/consumer.json'))
                        if receipts or proc.poll() is not None:
                            break
                        time.sleep(0.2)
                    if mode == 'interrupt' and receipts:
                        proc.send_signal(signal.SIGINT)
                    log, _ = proc.communicate(timeout=30)
                    self.assertEqual(proc.returncode, code, log)
                    self.assertEqual(len(receipts), 1, log)
                    consumer = json.loads(receipts[0].read_text())
                    self.assertTrue(consumer['assertionsPassed'])
                    result = json.loads(receipts[0].with_name('result.json').read_text())
                    self.assertEqual(result['cleanupErrors'], [])
                    for args in [['ps', '-aq'], ['network', 'ls', '-q'], ['volume', 'ls', '-q']]:
                        remaining = subprocess.check_output(['docker', *args, '--filter',
                            'label=com.docker.compose.project=' + result['project']], text=True, timeout=10).strip()
                        self.assertFalse(remaining)
                    gate = subprocess.check_output(['docker', 'ps', '-aq', '--filter',
                        'name=^/clicksec-test-admission$'], text=True, timeout=10).strip()
                    self.assertFalse(gate)
                    print(json.dumps({'mode': mode, 'consumer': consumer, 'result': result}), flush=True)
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.communicate(timeout=40)


if __name__ == '__main__':
    unittest.main()
