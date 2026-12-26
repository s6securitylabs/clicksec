"""Regression corpus from the rejected lifecycle candidate, plus controls."""
import importlib.util
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('lifecycle', ROOT / 'scripts/test-environment.py')
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)


class ReviewCorpus(unittest.TestCase):
    def test_original_probes_unchanged(self):
        probes = json.loads((Path(__file__).parent / 'fixtures/lifecycle-review-probes.json').read_text())
        for probe in probes:
            result = subprocess.run(shlex.split(probe['command']), cwd=ROOT,
                                    capture_output=True, text=True, timeout=15)
            if probe['id'] == 'item_26':
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('Another ClickSec environment exists: e2e-0-db-1', result.stdout)
                self.assertNotIn('Cleanup errors: [] recorded gate: None', result.stdout)
                self.assertIn('Three-service aggregate: 3.0 6442450944', result.stdout)
            else:
                # The original probe assumes acceptance; rejection raises at
                # its first raw container. Test both names separately below.
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Another ClickSec environment exists:', result.stderr)
                self.assertNotIn('Admission accepts', result.stdout)


class AdmissionCorrections(unittest.TestCase):
    def test_unlabelled_raw_residue_is_refused_and_preserved(self):
        for name in ['clicksec-phase8-replay-kafka-23-12345', 'clicksec-07b02-12345-clickhouse']:
            with tempfile.TemporaryDirectory() as scratch:
                run = lifecycle.Run(30, Path(scratch))
                calls = []
                def call(args, **kwargs):
                    calls.append(args)
                    if 'create' in args:
                        return 'owned-gate'
                    if args[:3] == ['docker', 'ps', '-a']:
                        return json.dumps({'Names': name, 'Labels': ''})
                    return ''
                run.call = call
                try:
                    with self.assertRaisesRegex(ValueError, 'Another ClickSec'):
                        run.acquire('unused')
                    self.assertEqual(run.cleanup(), [])
                    self.assertEqual([c for c in calls if 'rm' in c], [['docker', 'rm', '-v', 'owned-gate']])
                finally:
                    run.log.close()

    def test_uncertain_creation_reconciles_only_own_gate(self):
        for mode in ['owned', 'foreign', 'unavailable']:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as scratch:
                run = lifecycle.Run(30, Path(scratch))
                calls = []
                def call(args, **kwargs):
                    calls.append(args)
                    if 'create' in args:
                        raise lifecycle.Stopped(130)
                    if 'inspect' in args:
                        if mode == 'unavailable':
                            return ''
                        return json.dumps({'Id': 'daemon-gate', 'Config': {'Labels': {
                            lifecycle.LABEL: run.project if mode == 'owned' else 'someone-else'}}})
                    return ''
                run.call = call
                try:
                    with self.assertRaises(lifecycle.Stopped):
                        run.acquire('unused')
                    errors = run.cleanup()
                    removed = [c for c in calls if 'rm' in c]
                    if mode == 'owned':
                        self.assertEqual(errors, [])
                        self.assertEqual(removed, [['docker', 'rm', '-v', 'daemon-gate']])
                    else:
                        self.assertEqual(removed, [])
                        self.assertEqual(bool(errors), mode == 'unavailable')
                finally:
                    run.log.close()


class PayloadDockerPolicy(unittest.TestCase):
    def test_raw_creation_never_reaches_daemon(self):
        for args in [['run', '-d', 'fixture'], ['create', 'fixture'],
                     ['volume', 'create', 'leak'], ['network', 'create', 'leak'],
                     ['compose', 'up', '-d'], ['--context', 'elsewhere', 'run', 'fixture']]:
            with self.subTest(args=args), patch.object(lifecycle.os, 'execv') as execute:
                with self.assertRaisesRegex(ValueError, 'Unowned Docker'):
                    lifecycle.payload_docker('/unused/docker', 'owned', '/unused/compose', args)
                execute.assert_not_called()

    def test_owned_compose_queries_and_exec_are_allowed(self):
        with tempfile.TemporaryDirectory() as scratch:
            compose = Path(scratch) / 'compose.json'
            compose.write_text(json.dumps({'services': {'db': {'image': 'fixture'}}}))
            for tail in [['images', '-q', 'db'], ['exec', '-T', 'db', 'mongosh', '--quiet']]:
                args = ['compose', '-p', 'owned', '-f', str(compose), *tail]
                with patch.object(lifecycle.os, 'execv') as execute:
                    lifecycle.payload_docker('/unused/docker', 'owned', str(compose), args)
                    execute.assert_called_once_with('/unused/docker', ['/unused/docker', *args])
            for tail in [['run', 'db', 'true'], ['exec', '--privileged', 'db', 'true'],
                         ['exec', '-T', 'foreign', 'true']]:
                with self.assertRaisesRegex(ValueError, 'Unowned Docker'):
                    lifecycle.payload_docker('/unused/docker', 'owned', str(compose),
                        ['compose', '-p', 'owned', '-f', str(compose), *tail])

    def test_exec_requires_the_actual_container_owner_label(self):
        for owner in ['owned', 'foreign']:
            with patch.object(lifecycle.subprocess, 'check_output', return_value=owner), \
                    patch.object(lifecycle.os, 'execv') as execute:
                if owner == 'owned':
                    lifecycle.payload_docker('/unused/docker', 'owned', '/unused/compose', ['exec', 'id', 'true'])
                    execute.assert_called_once()
                else:
                    with self.assertRaisesRegex(ValueError, 'Unowned Docker'):
                        lifecycle.payload_docker('/unused/docker', 'owned', '/unused/compose', ['exec', 'id', 'true'])
                    execute.assert_not_called()


class ExecutableCIPath(unittest.TestCase):
    def test_package_runner_and_cleanup_share_one_owner(self):
        # Execute both levels of the package runner. Only external tools and
        # the final Playwright payload are fake.
        for code in [0, 23, 125]:
            with self.subTest(code=code), tempfile.TemporaryDirectory() as scratch:
                root = Path(scratch)
                tools = {
                    'sudo': '#!/bin/sh\nexec "$@"\n',
                    'systemctl': '#!/bin/sh\nif [ "$2" = show ]; then echo inactive; fi\n',
                    'systemd-run': '#!/usr/bin/env python3\nimport os,sys\na=sys.argv[sys.argv.index("--")+1:];os.execvp(a[0],a)\n',
                    'curl': '#!/bin/sh\nexit 0\n',
                    'yarn': '#!/bin/sh\nshift\nexec node scripts/run-e2e.mjs "$@"\n',
                    'npx': '#!/bin/sh\necho synthetic-playwright-reached\n' +
                        ('exec docker run -d unowned-fixture\n' if code == 125 else 'exit ' + str(code) + '\n'),
                    'docker': '''#!/usr/bin/env python3
import json,os,pathlib,sys
a=sys.argv[1:]
with open(os.environ['CALLS'],'a') as f:f.write(json.dumps(a)+'\\n')
if 'config' in a:print(json.dumps({'services':{'db':{'image':'unused'},'ch-server':{'image':'unused'}}}))
if 'create' in a:print('owned-gate')
''',
                }
                for name, body in tools.items():
                    (root / name).write_text(body)
                    (root / name).chmod(0o755)
                env = {**os.environ, 'PATH': str(root) + ':' + os.environ['PATH'],
                       'CALLS': str(root / 'calls'), 'CLICKSEC_TEST_EVIDENCE_DIR': str(root / 'evidence'),
                       'CLICKSEC_REPLAY_KAFKA_LIVE': '1', 'CLICKSEC_PIPELINE_DELIVERY_LIVE': '1'}
                env.pop('CLICKSEC_TEST_PROJECT', None)
                result = subprocess.run(['node', 'packages/app/scripts/run-e2e.mjs', '--shard=1/4'],
                                        env=env, cwd=ROOT, capture_output=True, text=True, timeout=15)
                self.assertEqual(result.returncode, code, result.stdout + result.stderr)
                calls = [json.loads(line) for line in (root / 'calls').read_text().splitlines()]
                self.assertEqual(sum('create' in a for a in calls), 1)
                self.assertEqual(sum('up' in a for a in calls), 1)
                self.assertEqual(sum('down' in a for a in calls), 1)
                self.assertFalse(any('run' in a for a in calls), 'raw run reached the daemon')
                receipts = list((root / 'evidence').glob('*/result.json'))
                self.assertEqual(len(receipts), 1)
                receipt = json.loads(receipts[0].read_text())
                self.assertEqual(receipt['exit'], code)
                self.assertEqual(receipt['cleanupErrors'], [])
                log = receipts[0].with_name('runner.log').read_text()
                self.assertIn('synthetic-playwright-reached', log)
                if code == 125:
                    self.assertIn('Unowned Docker fixture operation refused', log)


class FixtureOwnership(unittest.TestCase):
    def test_actual_consumers_use_owner_context(self):
        paths = ['packages/api/src/opamp/__tests__/managedWriterCollectorFixture.ts',
                 'packages/api/src/routers/api/__tests__/pipelineLifecycleE3.int.test.ts']
        for path in paths:
            source = (ROOT / path).read_text()
            self.assertNotIn('`int-${slot}`', source)
            self.assertIn('process.env.CLICKSEC_TEST_PROJECT', source)
            self.assertIn('process.env.COMPOSE_FILE', source)
            self.assertIn('`${project}_internal`', source)

    def test_managed_writer_resolves_image_and_network_from_random_owner(self):
        # Evaluate the actual exported function with Docker stubbed, including
        # its missing-context refusal. No integration services are contacted.
        script = r'''
const assert = require('node:assert/strict');
const fs = require('node:fs');
const source = fs.readFileSync('packages/api/src/opamp/__tests__/managedWriterCollectorFixture.ts', 'utf8');
const body = source.split('export const managedWriterCollectorImage = async () => {')[1].split('\n};')[0];
const calls = [];
const image = 'a'.repeat(64);
const env = {CLICKSEC_TEST_PROJECT: 'clicksec-test-1234567890abcdef', COMPOSE_FILE: '/private/owned/compose.json'};
const resolve = new (Object.getPrototypeOf(async function(){}).constructor)('process', 'execFile', body);
(async () => {
  const context = await resolve({env}, async (...args) => { calls.push(args); return {stdout: image}; });
  assert.deepEqual(context, {image, network: env.CLICKSEC_TEST_PROJECT + '_internal'});
  assert.deepEqual(calls, [['docker', ['compose', '-p', env.CLICKSEC_TEST_PROJECT, '-f', env.COMPOSE_FILE, 'images', '-q', 'otel-collector']]]);
  await assert.rejects(resolve({env: {}}, () => { throw new Error('Docker must not run'); }), /test lifecycle owner/);
})().catch(error => { console.error(error); process.exit(1); });
'''
        subprocess.run(['node', '-e', script], cwd=ROOT, check=True, capture_output=True, text=True, timeout=10)


if __name__ == '__main__':
    unittest.main()
