#!/usr/bin/env node
// Run only inside a new, explicitly frozen candidate; no dependency installation.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import {
  verifyCandidateSources,
  verifyCandidateTopology,
} from '../ci/clicksec-isolated-candidate.mjs';
import { sourceIdentity } from './packaged-collector-runtime.mjs';
import { verifyFontInputs } from './release-font-inputs.mjs';
import {
  appSourceIdentity,
  artifactHashes,
} from './release-candidate-artifacts.mjs';

const root = resolve(process.argv[2] ?? '');
const output = resolve(process.argv[3] ?? '');
assert.ok(
  process.argv[2] && process.argv[3],
  'Usage: build-release-candidate <frozen-root> <new-build-evidence>',
);
const manifest = JSON.parse(
  await readFile(join(root, '.clicksec-candidate-manifest.json'), 'utf8'),
);
verifyCandidateSources(root, manifest);
verifyCandidateTopology(root, manifest.topology);
assert.ok(
  process.env.CLICKSEC_RELEASE_FONT_INPUTS,
  'Frozen genuine font inputs are required for a network-independent build',
);
const fontInputs = await verifyFontInputs(
  process.env.CLICKSEC_RELEASE_FONT_INPUTS,
);
await mkdir(output, { mode: 0o700 });
const env = {
  NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fontInputs.modulePath,
  PATH: process.env.PATH,
  HOME: output,
  NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
  DOTENV_CONFIG_PATH: '/dev/null',
  NEXT_TELEMETRY_DISABLED: '1',
  HDX_PREVIEW_INLINE_API: 'false',
  NEXT_PUBLIC_IS_LOCAL_MODE: 'false',
  NEXT_PUBLIC_THEME: 'clicksec',
  NEXT_PUBLIC_IS_OSS: 'true',
  NX_DAEMON: 'false',
  NX_SKIP_NX_CACHE: 'true',
};
const commands = [
  ['common', 'packages/common-utils', 'build'],
  ['api', 'packages/api', 'build'],
  ['app', 'packages/app', 'build'],
];
const executions = [];
for (const [name, directory, script] of commands) {
  const startedAt = new Date().toISOString();
  let log = '';
  const child = spawn(
    process.execPath,
    [join(root, '.yarn/releases/yarn-4.13.0.cjs'), 'run', script],
    { cwd: join(root, directory), env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.on('data', data => {
    log += data;
  });
  child.stderr.on('data', data => {
    log += data;
  });
  const code = await new Promise((done, reject) => {
    child.on('error', reject);
    child.on('exit', done);
  });
  await writeFile(join(output, `${name}-build.log`), log, { mode: 0o600 });
  executions.push({
    name,
    command: ['yarn', 'run', script],
    cwd: directory,
    startedAt,
    completedAt: new Date().toISOString(),
    code,
  });
  assert.equal(code, 0, `${name} build failed; see ${output}`);
}
verifyCandidateSources(root, manifest);
verifyCandidateTopology(root, manifest.topology);
assert.equal(
  (await verifyFontInputs(fontInputs.directory)).manifestSha256,
  fontInputs.manifestSha256,
);
for (const [name, identity, directories] of [
  [
    'api',
    sourceIdentity(manifest.entries, 'api'),
    ['packages/api/build', 'packages/common-utils/dist'],
  ],
  [
    'app',
    appSourceIdentity(manifest.entries),
    ['packages/app/.next', 'packages/app/public'],
  ],
]) {
  await writeFile(
    join(output, `${name}-artifacts.json`),
    JSON.stringify(
      {
        sourceIdentity: identity,
        artifacts: await artifactHashes(root, directories),
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
}
await writeFile(
  join(output, 'build-receipt.json'),
  JSON.stringify(
    { head: manifest.head, environment: env, fontInputs, executions },
    null,
    2,
  ) + '\n',
  { mode: 0o600 },
);
process.stdout.write(JSON.stringify({ status: 'passed', root, output }) + '\n');
