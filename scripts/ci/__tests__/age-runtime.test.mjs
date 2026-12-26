import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const read = path =>
  readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');

test('age runtime target admission accepts only linux/amd64', async t => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'clicksec-age-target-'));
  t.after(() => rm(fixture, { force: true, recursive: true }));
  const marker = path.join(fixture, 'curl-invoked');
  const curl = path.join(fixture, 'curl');
  await writeFile(curl, '#!/bin/sh\n: > "$AGE_TEST_CURL_MARKER"\nexit 91\n');
  await chmod(curl, 0o755);

  const runTarget = (targetOs, targetArch) =>
    spawnSync('/bin/sh', ['docker/age/install.sh'], {
      cwd: new URL('../../..', import.meta.url),
      encoding: 'utf8',
      env: {
        ...process.env,
        AGE_TEST_CURL_MARKER: marker,
        PATH: `${fixture}:${process.env.PATH}`,
        TARGETARCH: targetArch,
        TARGETOS: targetOs,
      },
    });

  const amd64 = runTarget('linux', 'amd64');
  assert.equal(amd64.status, 91, 'linux/amd64 must reach verified acquisition');
  await rm(marker, { force: true });

  for (const [targetOs, targetArch] of [
    ['linux', 'arm64'],
    ['linux', '386'],
    ['darwin', 'amd64'],
  ]) {
    const rejected = runTarget(targetOs, targetArch);
    assert.equal(
      rejected.status,
      64,
      `${targetOs}/${targetArch} must fail target admission`,
    );
    assert.match(rejected.stderr, /Unsupported target/);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  }
});

test('age v1.3.2 runtime source rebuild stays closed and verified', async () => {
  const installer = await read('docker/age/install.sh');
  for (const required of [
    'AGE_VERSION=v1.3.2',
    'AGE_REVISION=b74dce4cdbe35b5e5f66c06d9612b72f89028758',
    'AGE_SOURCE_SHA=bc05c14997560754e4b03a3be4f39bce527802eeb45585ca1ae6ca088fe37994',
    'AGE_X_CRYPTO_VERSION=v0.56.0',
    'AGE_GO_MOD_SHA=c993cee8e71eb01fb7b2e2994cf4f0c4f1181eea1ae5008d2d968b2c7e001b43',
    'AGE_GO_SUM_SHA=070290d7981323d6b300baed7d394d375d1a62e89d53f3626325c049b5bd7d15',
    'linux/amd64',
    'https://github.com/FiloSottile/age/archive/${AGE_REVISION}.tar.gz',
    'sha256sum -c',
    'go get golang.org/x/crypto@"$AGE_X_CRYPTO_VERSION"',
    "go list -m -f '{{.Version}}' golang.org/x/crypto",
    'go test ./...',
    'CGO_ENABLED=0',
    '-trimpath',
    '-buildvcs=false',
    'func init() { Version = "$AGE_VERSION" }',
    'GOTOOLCHAIN=local',
  ]) {
    assert.ok(
      installer.includes(required),
      `missing age build invariant: ${required}`,
    );
  }
  assert.doesNotMatch(installer, /arm64|aarch64/);
  assert.doesNotMatch(installer, /age-plugin/);
  assert.doesNotMatch(installer, /releases\/download|sigsum-verify/);
  assert.match(installer, /Unsupported target/);
});

test('the dependency inventory separates amd64 support from arm64 history', async () => {
  const inventory = await read('docs/clicksec/dependency-inventory.md');
  const ageRow = inventory
    .split('\n')
    .find(line => /^\|\s*Pinned age CLI source build\s*\|/.test(line));

  assert.ok(ageRow, 'dependency inventory must contain the age runtime row');
  assert.match(ageRow, /Linux amd64 only/);
  assert.match(ageRow, /arm64 admission remains historical evidence only/);
  assert.doesNotMatch(
    ageRow,
    /amd64 and arm64 release artifacts|those two targets/,
  );
});

test('API images install only the fixed binaries and persistent keystore', async () => {
  for (const path of ['packages/api/Dockerfile', 'docker/hyperdx/Dockerfile']) {
    const dockerfile = await read(path);
    assert.match(
      dockerfile,
      /golang:1\.27\.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS age-runtime/,
    );
    assert.doesNotMatch(dockerfile, /AS age-sigsum-verifier/);
    assert.match(
      dockerfile,
      /COPY --from=age-runtime \/out\/opt\/clicksec \/opt\/clicksec/,
    );
    assert.match(dockerfile, /\/var\/lib\/clicksec\/keystore/);
  }

  const [base, reference] = await Promise.all([
    read('docker-compose.yml'),
    read('docker-compose.reference.yml'),
  ]);
  assert.match(base, /pipeline_keys:\/var\/lib\/clicksec\/keystore/);
  assert.match(reference, /ref_pipeline_keys:\/var\/lib\/clicksec\/keystore/);
});
