import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const REFRESH_ENV = path.join(REPO_ROOT, 'docker/hyperdx/refresh-env.js');
const ENTRY_PROD = path.join(REPO_ROOT, 'docker/hyperdx/entry.prod.sh');
const ENV_FILE = 'packages/app/packages/app/public/__ENV.js';

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.NEXT_BUILD_THEME;
  delete env.NEXT_PUBLIC_THEME;
  return { ...env, ...overrides };
}

function runRefresh({ bakedTheme = 'clicksec', env = {} } = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'refresh-env-parity-'));
  const envPath = path.join(cwd, ENV_FILE);
  const initial = `window.__ENV = ${JSON.stringify({
    NEXT_PUBLIC_THEME: bakedTheme,
    NEXT_PUBLIC_EXISTING: 'baked-value',
  })};`;

  mkdirSync(path.dirname(envPath), { recursive: true });
  writeFileSync(envPath, initial);

  const result = spawnSync(process.execPath, [REFRESH_ENV], {
    cwd,
    env: cleanEnv(env),
    encoding: 'utf8',
  });
  const contents = readFileSync(envPath, 'utf8');
  rmSync(cwd, { recursive: true, force: true });

  return { ...result, contents, initial };
}

function parseEnvFile(contents) {
  return JSON.parse(
    contents.replace(/^window\.__ENV\s*=\s*/, '').replace(/;\s*$/, ''),
  );
}

test('a build/runtime theme mismatch fails before modifying __ENV.js', () => {
  const result = runRefresh({
    env: {
      NEXT_BUILD_THEME: 'clicksec',
      NEXT_PUBLIC_THEME: 'hyperdx',
    },
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.contents, result.initial);
  assert.equal(
    result.stderr.trim(),
    'Brand mismatch: image was built for "clicksec" but NEXT_PUBLIC_THEME is "hyperdx" — refusing to start; rebuild with the matching build arg or drop the runtime override.',
  );
  assert.match(
    readFileSync(ENTRY_PROD, 'utf8'),
    /^node \/etc\/local\/refresh-env\.js \|\| exit 1$/m,
    'entry.prod.sh must abort before starting the app when the guard fails',
  );
});

test('matching build/runtime themes merge successfully', () => {
  const result = runRefresh({
    env: {
      NEXT_BUILD_THEME: 'clicksec',
      NEXT_PUBLIC_THEME: 'clicksec',
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseEnvFile(result.contents), {
    NEXT_PUBLIC_THEME: 'clicksec',
    NEXT_PUBLIC_EXISTING: 'baked-value',
  });
});

test('a build marker with no runtime theme preserves the baked theme', () => {
  const result = runRefresh({
    env: { NEXT_BUILD_THEME: 'clicksec' },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseEnvFile(result.contents).NEXT_PUBLIC_THEME, 'clicksec');
});

test('a legacy image with no build marker keeps runtime-override behavior', () => {
  const result = runRefresh({
    env: { NEXT_PUBLIC_THEME: 'hyperdx' },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseEnvFile(result.contents).NEXT_PUBLIC_THEME, 'hyperdx');
});

test('empty build markers and runtime themes are treated as unset', () => {
  const legacyResult = runRefresh({
    env: {
      NEXT_BUILD_THEME: '',
      NEXT_PUBLIC_THEME: 'hyperdx',
    },
  });
  assert.equal(legacyResult.status, 0, legacyResult.stderr);
  assert.equal(
    parseEnvFile(legacyResult.contents).NEXT_PUBLIC_THEME,
    'hyperdx',
  );

  const pinnedResult = runRefresh({
    env: {
      NEXT_BUILD_THEME: 'clicksec',
      NEXT_PUBLIC_THEME: '',
    },
  });
  assert.equal(pinnedResult.status, 0, pinnedResult.stderr);
  assert.equal(
    parseEnvFile(pinnedResult.contents).NEXT_PUBLIC_THEME,
    'clicksec',
  );
});
