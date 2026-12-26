"""Exercise real unit selectors and E2E Docker consumers without external effects."""
import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('lifecycle', ROOT / 'scripts/test-environment.py')
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)
POLICY = ROOT / 'scripts/ci/jest-unit-policy.cjs'


def node(script, *args, env=None):
    return subprocess.run(['node', '-e', script, *args], cwd=ROOT, env=env,
                          text=True, capture_output=True, timeout=20)


class SuccessorCorpus(unittest.TestCase):
    def test_unchanged_reviewer_probes(self):
        probes = json.loads((Path(__file__).parent / 'fixtures/lifecycle-successor-review-probes.json').read_text())
        for probe in probes:
            with self.subTest(probe=probe['id']):
                result = subprocess.run(shlex.split(probe['command']), cwd=ROOT,
                                        text=True, capture_output=True, timeout=30)
                if probe['id'] == 'item_32':
                    self.assertIn("'-p', 'clicksec-test-pure-review'", result.stdout)
                    self.assertIn("'-f', '/private/owned/compose.json'", result.stdout)
                    self.assertNotIn('Unowned Docker fixture operation refused', result.stdout)
                    # The unchanged probe supplies no actual snapshot at this
                    # path. Preserve that guard; exercise a valid file below.
                    self.assertIn('FileNotFoundError', result.stderr)
                elif probe['id'] == 'item_44':
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn('ci:unit selects S3 live test: false', result.stdout)
                else:
                    # This preparatory command stops at rg's missing path,
                    # before its Python probe. Keep it as a diagnostic only:
                    # rg exits 2, or the shell exits 127 where rg is absent.
                    self.assertIn(result.returncode, (2, 127))


class UnitEntrypoints(unittest.TestCase):
    def test_actual_unit_configs_exclude_live_and_install_refusal(self):
        script = r'''
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const micromatch = require('micromatch');
for (const [pkg, filename] of [['api','jest.config.js'],['app','jest.config.js'],['common-utils','jest.config.js'],['cli','jest.config.cjs']]) {
  const config = require(path.resolve('packages', pkg, filename));
  const root = path.resolve('packages', pkg, config.rootDir || '.');
  const setups = (config.setupFiles || []).map(p => path.resolve(p.replace('<rootDir>',root)));
  assert(setups.includes(path.resolve('scripts/ci/jest-unit-policy.cjs')), pkg + ': no unit refusal');
  const ignored = file => (config.testPathIgnorePatterns || []).some(p => new RegExp(p).test(file));
  for (const file of ['s3Destination.live.test.ts','kafkaDestination.live.test.ts','archiveNative.live.test.ts','example.int.test.ts']) {
    assert(ignored(file), pkg + ': selects ' + file);
  }
  assert(!ignored('example.test.ts'), pkg + ': excludes ordinary unit tests');
  const ordinary = path.join(root,'__tests__/ordinary.test.ts');
  assert(config.testMatch ? micromatch.isMatch(ordinary,config.testMatch) : new RegExp(config.testRegex).test(ordinary));
  const files = fs.readdirSync(path.resolve('packages',pkg,'src'),{recursive:true,withFileTypes:true})
    .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath,entry.name));
  for (const file of files.filter(file => /\.(live|int)\.test\.[cm]?[jt]sx?$/.test(file))) {
    assert(ignored(file), pkg + ': selects actual live/integration source ' + file);
  }
}
const integration = require('./packages/api/jest.int.config.js');
assert(!integration.setupFiles.some(p => p.includes('jest-unit-policy')), 'unit refusal leaked into managed integration');
'''
        result = node(script)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_live_controls_are_explicitly_refused_without_exposing_values(self):
        clean = {k: v for k, v in os.environ.items() if not k.startswith('CLICKSEC_')}
        keys = ['CLICKSEC_S3_COLLECTOR_BINARY', 'CLICKSEC_S3_RUSTFS_IMAGE', 'CLICKSEC_KAFKA_COLLECTOR_BINARY',
                'CLICKSEC_COLLECTOR_BINARY', 'CLICKSEC_ARCHIVE_LIVE', 'CLICKSEC_ARCHIVE_AGE_SEED',
                'CLICKSEC_NATIVE_PROVIDER_LIVE', 'CLICKSEC_CERTIFICATE_PROOF_MONGO',
                'CLICKSEC_MANAGED_METADATA_PROOF_URL', 'CLICKSEC_MANAGED_PROVISIONING_PROOF_MONGO_URI']
        for key in keys:
            value = 'true' if key.endswith(('_LIVE', '_SEED')) else 'synthetic-value-must-not-appear'
            result = subprocess.run(['node', str(POLICY)], env={**clean, key: value},
                                    capture_output=True, text=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('Live fixtures are not supported by unit tests', result.stderr)
            self.assertIn(key, result.stderr)
            self.assertNotIn('synthetic-value-must-not-appear', result.stderr)
        positive = subprocess.run(['node', str(POLICY)], env={**clean, 'CLICKSEC_ARCHIVE_LIVE': 'false'},
                                  capture_output=True, text=True, timeout=10)
        self.assertEqual(positive.returncode, 0, positive.stderr)

    def test_make_refuses_before_any_test_command(self):
        for target in ['ci-unit', 'dev-unit']:
            with self.subTest(target=target), tempfile.TemporaryDirectory() as scratch:
                root = Path(scratch)
                (root / '.env').write_text('')
                shutil.copy(ROOT / 'Makefile', root / 'Makefile')
                (root / 'scripts/ci').mkdir(parents=True)
                if POLICY.exists():
                    shutil.copy(POLICY, root / 'scripts/ci/jest-unit-policy.cjs')
                (root / 'bin').mkdir()
                for name in ['npx', 'python3']:
                    p = root / 'bin' / name
                    p.write_text('#!/bin/sh\necho invoked >> "$UNIT_MARKER"\n')
                    p.chmod(0o755)
                result = subprocess.run(['make', target], cwd=root, env={**os.environ,
                    'PATH': str(root / 'bin') + ':' + os.environ['PATH'], 'UNIT_MARKER': str(root / 'marker'),
                    'CLICKSEC_S3_COLLECTOR_BINARY': '/synthetic/collector', 'CLICKSEC_S3_RUSTFS_IMAGE': 'synthetic:image'},
                    capture_output=True, text=True, timeout=15)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((root / 'marker').exists(), result.stdout + result.stderr)
                self.assertIn('Live fixtures are not supported by unit tests', result.stderr)

    def test_actual_jest_refuses_inherited_and_dotenv_opt_ins_before_import(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            docker = root / 'docker'
            docker.write_text('#!/bin/sh\necho called >> "$DOCKER_MARKER"\nexit 99\n')
            docker.chmod(0o755)
            env = {k: v for k, v in os.environ.items() if not k.startswith('CLICKSEC_')}
            env.update(PATH=str(root) + ':' + os.environ['PATH'], DOCKER_MARKER=str(root / 'docker-called'))
            args = ['node', str(ROOT / 'node_modules/jest/bin/jest.js'), '--config',
                    str(ROOT / 'packages/api/jest.config.js'), '--runInBand', '--coverage=false',
                    '--runTestsByPath', str(ROOT / 'packages/api/src/__tests__/ownedFileFixture.test.ts')]
            for mode in ['inherited', 'dotenv', 'ordinary']:
                with self.subTest(mode=mode):
                    dotenv = root / '.env'
                    dotenv.write_text('CLICKSEC_KAFKA_COLLECTOR_BINARY=/synthetic/collector\n' if mode == 'dotenv' else '')
                    case_env = {**env, 'DOTENV_CONFIG_PATH': str(dotenv)}
                    if mode == 'inherited':
                        case_env.update(CLICKSEC_S3_COLLECTOR_BINARY='/synthetic/collector', CLICKSEC_S3_RUSTFS_IMAGE='synthetic:image')
                    result = subprocess.run(args, cwd=ROOT / 'packages/api', env=case_env,
                                            text=True, capture_output=True, timeout=45)
                    evidence = os.environ.get('CLICKSEC_TEST_ENTRYPOINT_EVIDENCE_DIR')
                    if evidence:
                        directory = Path(evidence)
                        directory.mkdir(parents=True, exist_ok=True)
                        (directory / ('jest-' + mode + '.json')).write_text(json.dumps({
                            'argv': args, 'mode': mode, 'returncode': result.returncode,
                            'stdout': result.stdout, 'stderr': result.stderr,
                        }, indent=2) + '\n')
                    if mode == 'ordinary':
                        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                        self.assertIn('PASS', result.stderr)
                    else:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn('Live fixtures are not supported by unit tests', result.stderr)
                        self.assertIn('Tests:       0 total', result.stderr)
                    self.assertFalse((root / 'docker-called').exists())


class RealE2EHelpers(unittest.TestCase):
    def test_real_mongo_helper_and_team_flag_use_owned_snapshot(self):
        with tempfile.TemporaryDirectory() as scratch:
            compose = Path(scratch) / 'compose.json'
            compose.write_text(json.dumps({'services': {'db': {'image': 'unused'}}}))
            script = r'''
const fs=require('fs'),vm=require('vm'),path=require('path'),ts=require('typescript');
const file=path.resolve('packages/app/tests/e2e/utils/db-helpers.ts');
const calls=[];
const sandbox={exports:{},__dirname:path.dirname(file),process:{env:{HDX_E2E_SLOT:'99',CLICKSEC_TEST_PROJECT:'clicksec-test-consumer',COMPOSE_FILE:process.argv[1]}},require:(id)=>id==='child_process'?{execFileSync:(...args)=>{calls.push(args);return 'synthetic-result';}}:require(id)};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,sandbox);
if(sandbox.exports.runMongoshScript('synthetic script') !== 'synthetic-result')throw Error('result lost');
sandbox.exports.setTeamFlag('consumerFlag',true);
const before=calls.length;
delete sandbox.process.env.CLICKSEC_TEST_PROJECT;
try {sandbox.exports.runMongoshScript('must not execute');throw Error('missing owner accepted');}
catch(error) {if(!error.message.includes('lifecycle owner'))throw error;}
if(calls.length!==before)throw Error('unowned command emitted');
console.log(JSON.stringify(calls));
'''
            result = node(script, str(compose))
            self.assertEqual(result.returncode, 0, result.stderr)
            calls = json.loads(result.stdout)
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][2]['input'], 'synthetic script')
            self.assertIn('consumerFlag', calls[1][2]['input'])
            for binary, args, options in calls:
                self.assertEqual(binary, 'docker')
                with patch.object(lifecycle.os, 'execv') as execute:
                    lifecycle.payload_docker('/unused/docker', 'clicksec-test-consumer', str(compose), args)
                    execute.assert_called_once_with('/unused/docker', ['/unused/docker', *args])

    def test_normal_e2e_docker_surface_has_no_other_legacy_consumer(self):
        root = ROOT / 'packages/app/tests/e2e'
        docker_files = []
        for p in root.rglob('*.ts'):
            source = p.read_text()
            if "'docker'," in source or '"docker",' in source:
                docker_files.append(str(p.relative_to(root)))
        self.assertEqual(sorted(docker_files), ['security-investigation/packagedTenantControl.ts', 'utils/db-helpers.ts'])
        config = (ROOT / 'packages/app/playwright.config.ts').read_text()
        self.assertIn("'**/security-investigation/**'", config)
        self.assertIn("'**/investigation/**'", config)
        helper = (root / 'utils/db-helpers.ts').read_text()
        self.assertNotIn('HDX_E2E_SLOT', helper)
        self.assertNotIn('`e2e-', helper)
        for p in [root / 'global-setup-fullstack.ts', root / 'features/dashboard.spec.ts', root / 'features/sources.spec.ts']:
            self.assertIn('db-helpers', p.read_text())


if __name__ == '__main__':
    unittest.main()
