"""Exercise the supported Make entry point with a deterministic Docker boundary."""
import json
import os
from pathlib import Path
import shutil
import signal
import time
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]


class SupportedLifecycle(unittest.TestCase):
    def test_failed_initialization_removes_started_services(self):
        with tempfile.TemporaryDirectory(prefix='clicksec-lifecycle-') as scratch:
            root = Path(scratch)
            (root / '.env').write_text('')
            shutil.copy(ROOT / 'Makefile', root / 'Makefile')
            (root / 'scripts').mkdir()
            (root / 'bin').mkdir()
            (root / 'scripts/ensure-dev-portal.sh').write_text('exit 0\n')
            (root / 'scripts/init-ci-mongo-replica-set.sh').write_text('exit 23\n')
            (root / 'docker-compose.ci.yml').write_text('services: {}\n')
            runner = ROOT / 'scripts/test-environment.py'
            if runner.exists():
                shutil.copy(runner, root / 'scripts/test-environment.py')
            docker = root / 'bin/docker'
            docker.write_text('''#!/usr/bin/env python3
import os, pathlib, sys
args = sys.argv[1:]
state = pathlib.Path(os.environ['FIXTURE_STATE'])
if 'up' in args:
    state.write_text('running')
elif 'down' in args:
    state.unlink(missing_ok=True)
elif 'config' in args:
    print('{"services":{"db":{"image":"fixture:local"}},"networks":{},"volumes":{}}')
elif 'create' in args:
    print('fixture-admission-id')
elif 'inspect' in args:
    print('[]')
''')
            docker.chmod(0o755)
            # systemd's cgroup behavior has a separate live proof. Here execute
            # only the requested payload, so the regression needs no daemon.
            systemd = root / 'bin/systemd-run'
            systemd.write_text('''#!/usr/bin/env python3
import os,sys
args = sys.argv[sys.argv.index('--') + 1:]
os.execvp(args[0], args)
''')
            systemd.chmod(0o755)
            systemctl = root / 'bin/systemctl'
            systemctl.write_text('#!/bin/sh\nif [ \"$2\" = show ]; then echo inactive; fi\nexit 0\n')
            systemctl.chmod(0o755)
            env = {**os.environ, 'PATH': str(root / 'bin') + ':' + os.environ['PATH'],
                   'FIXTURE_STATE': str(root / 'running'), 'HOME': str(root),
                   'CLICKSEC_TEST_EVIDENCE_DIR': str(root / 'evidence')}
            result = subprocess.run(['make', 'dev-int'], cwd=root, env=env,
                                    capture_output=True, text=True, timeout=15)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((root / 'running').exists(), result.stdout + result.stderr)
            self.assertIn('23', result.stdout + result.stderr, 'the initialization failure must be reached')



# Load the executable itself; these checks guard admission before any Docker up.
import importlib.util
spec = importlib.util.spec_from_file_location('test_environment', ROOT / 'scripts/test-environment.py')
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)


class AdmissionPolicy(unittest.TestCase):
    def config(self, **service):
        return {'services': {'db': {'image': 'fixture:local', **service}}, 'volumes': {}, 'networks': {}}

    def test_limits_do_not_raise_smaller_fixture_limits(self):
        config = lifecycle.bounded_config(self.config(cpus=0.25, mem_limit=64 * 1024 ** 2, pids_limit=32), 'clicksec-test-proof', [])
        db = config['services']['db']
        self.assertEqual(db['cpus'], 0.25)
        self.assertEqual(db['mem_limit'], 64 * 1024 ** 2)
        self.assertEqual(db['pids_limit'], 32)

    def test_all_service_and_deploy_limits_fit_the_total_budget(self):
        config = self.config(cpus=9, mem_limit=99 * 1024 ** 3, deploy={'resources': {'limits': {'cpus': '12'}}})
        config['services']['second'] = {'image': 'fixture:local'}
        result = lifecycle.bounded_config(config, 'clicksec-test-proof', [])
        self.assertLessEqual(sum(s['cpus'] for s in result['services'].values()), 3)
        self.assertLessEqual(sum(s['mem_limit'] for s in result['services'].values()), 6 * 1024 ** 3)
        for service in result['services'].values():
            self.assertEqual(service['restart'], 'no')
            self.assertTrue(service['init'])
            self.assertNotIn('deploy', service)

    def test_external_resources_and_host_writes_are_refused(self):
        for kind in ('volumes', 'networks'):
            for entry in ({'external': True}, {'name': 'unrelated-data'}):
                config = self.config()
                config[kind]['data'] = entry
                with self.assertRaisesRegex(ValueError, 'project-owned'):
                    lifecycle.bounded_config(config, 'clicksec-test-proof', [])
        for options in ({'privileged': True}, {'network_mode': 'host'}, {'container_name': 'production'},
                        {'volumes': [{'type': 'bind', 'source': '/tmp/data', 'read_only': False}]}):
            with self.assertRaises(ValueError):
                lifecycle.bounded_config(self.config(**options), 'clicksec-test-proof', [])

class EntrypointWiring(unittest.TestCase):
    def test_e2e_uses_owned_runner_and_cannot_keep_services(self):
        source = (ROOT / 'scripts/test-e2e.sh').read_text()
        self.assertIn('test-environment.py', source)
        self.assertNotIn('SKIP_CLEANUP=true', source)
        package_runner = (ROOT / 'packages/app/scripts/run-e2e.mjs').read_text()
        self.assertIn('CLICKSEC_TEST_PROJECT', package_runner)

    def test_e2e_can_initialize_a_fresh_replica_set(self):
        with tempfile.TemporaryDirectory(prefix='clicksec-e2e-start-') as scratch:
            root = Path(scratch)
            docker = root / 'docker'
            docker.write_text("""#!/usr/bin/env python3
import os, pathlib, sys
state = pathlib.Path(os.environ['FIXTURE_STATE'])
args = ' '.join(sys.argv)
if 'rs.initiate' in args:
    state.write_text('primary')
elif 'insertOne' in args and not state.exists():
    print('not ready: no primary')
    sys.exit(1)
""")
            docker.chmod(0o755)
            for name, body in [('curl', 'exit 0'), ('sleep', 'exit 0'), ('yarn', 'echo ran-tests')]:
                executable = root / name
                executable.write_text('#!/bin/sh\n' + body + '\n')
                executable.chmod(0o755)
            result = subprocess.run(['bash', str(ROOT / 'scripts/test-e2e.sh')], cwd=root,
                env={**os.environ, 'PATH': str(root) + ':' + os.environ['PATH'],
                     'CLICKSEC_TEST_PROJECT': 'synthetic', 'COMPOSE_FILE': str(root / 'compose.json'),
                     'FIXTURE_STATE': str(root / 'primary')}, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertTrue((root / 'primary').exists())
            self.assertIn('ran-tests', result.stdout)

    def test_package_e2e_forwards_termination_to_its_owner(self):
        with tempfile.TemporaryDirectory(prefix='clicksec-e2e-signal-') as scratch:
            root = Path(scratch)
            bash = root / 'bash'
            bash.write_text("""#!/usr/bin/env python3
import os,pathlib,signal,time
root = pathlib.Path(os.environ['FIXTURE_STATE'])
def stop(number, frame):
    (root / 'terminated').write_text(str(number))
    raise SystemExit(128 + number)
signal.signal(signal.SIGTERM, stop)
(root / 'ready').write_text('yes')
time.sleep(15)
""")
            bash.chmod(0o755)
            env = {**os.environ, 'PATH': str(root) + ':' + os.environ['PATH'], 'FIXTURE_STATE': str(root)}
            env.pop('CLICKSEC_TEST_PROJECT', None)
            proc = subprocess.Popen(['node', str(ROOT / 'packages/app/scripts/run-e2e.mjs')], env=env, start_new_session=True)
            try:
                deadline = time.monotonic() + 3
                while not (root / 'ready').exists() and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertTrue((root / 'ready').exists())
                proc.terminate()
                proc.wait(timeout=3)
                self.assertTrue((root / 'terminated').exists(), 'the owner was left running after package runner termination')
                self.assertEqual(proc.returncode, 143)
            finally:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait(timeout=3)

    def test_integration_runs_only_through_the_lifecycle_runner(self):
        makefile = (ROOT / 'Makefile').read_text()
        recipe = makefile.split('\nci-int:\n', 1)[1].split('\n\n', 1)[0]
        self.assertIn('python3 scripts/test-environment.py -f docker-compose.ci.yml', recipe)
        self.assertIn('-t ci:int', recipe)
        fixtures = makefile.split('\nci-int-fixtures:\n', 1)[1].split('\n\n', 1)[0]
        self.assertIn('python3 scripts/test-environment.py -f docker-compose.ci.yml', fixtures)
        self.assertIn('scripts/ci/int-fixtures.sh', fixtures)
        # A workflow may call `make ci-int`, but must not run the suite or start
        # its containers directly.
        for workflow in (ROOT / '.github/workflows').iterdir():
            source = workflow.read_text()
            self.assertNotRegex(source, r'docker[ -]compose[^\n]*\bup\b', workflow.name)
            self.assertNotRegex(source, r'\bci:int\b', workflow.name)


class CleanupFailures(unittest.TestCase):
    def test_failed_removal_keeps_admission_closed(self):
        with tempfile.TemporaryDirectory() as scratch:
            run = lifecycle.Run(30, Path(scratch))
            run.gate = 'owned-gate-id'
            run.started = True
            run.compose = ['docker', 'compose', '-p', run.project]
            calls = []
            def fake_call(args, **kwargs):
                calls.append(args)
                if 'show' in args:
                    return 'inactive'
                if 'down' in args:
                    raise subprocess.CalledProcessError(1, args)
                if 'ps' in args:
                    return 'remaining-container'
                return '' if kwargs.get('capture') else 0
            run.call = fake_call
            errors = run.cleanup()
            run.log.close()
            self.assertTrue(errors)
            self.assertFalse(any(args[:2] == ['docker', 'rm'] for args in calls))
            self.assertLess(next(i for i, args in enumerate(calls) if 'logs' in args), next(i for i, args in enumerate(calls) if 'down' in args))

    def test_unknown_host_unit_state_keeps_admission_closed(self):
        with tempfile.TemporaryDirectory() as scratch:
            run = lifecycle.Run(30, Path(scratch))
            run.call = lambda *args, **kwargs: ''
            try:
                with self.assertRaisesRegex(ValueError, 'unit'):
                    run.stop_unit()
            finally:
                run.log.close()

    def test_legacy_residue_is_refused_without_removing_it(self):
        with tempfile.TemporaryDirectory() as scratch:
            run = lifecycle.Run(30, Path(scratch))
            calls = []
            def fake_call(args, **kwargs):
                calls.append(args)
                if 'create' in args:
                    return 'owned-gate-id'
                if 'ps' in args:
                    return json.dumps({'Names': 'legacy', 'Labels': 'com.docker.compose.project=clicksec-v03-old'})
                return ''
            run.call = fake_call
            with self.assertRaisesRegex(ValueError, 'Another ClickSec'):
                run.acquire('fixture:local')
            self.assertEqual(run.cleanup(), [])
            run.log.close()
            self.assertEqual([args for args in calls if 'rm' in args], [['docker', 'rm', '-v', 'owned-gate-id']])
            self.assertFalse(any('down' in args or 'up' in args for args in calls))


if __name__ == '__main__':
    unittest.main()
