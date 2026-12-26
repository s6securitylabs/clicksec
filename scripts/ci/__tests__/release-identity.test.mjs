import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = path =>
  readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');

const serviceBlock = (compose, service, nextService) => {
  const end = nextService == null ? '$' : `\\n  ${nextService}:`;
  return compose.match(
    new RegExp(`^  ${service}:\\n(?<body>[\\s\\S]*?)(?:${end})`, 'm'),
  )?.groups?.body;
};

test('every ClickSec image build receives the same release identity', async () => {
  const compose = await read('docker-compose.reference.yml');
  const services = [
    ['app', 'clicksec-preview-runner'],
    ['clicksec-preview-runner', 'otel-collector'],
    ['otel-collector', 'otel-collector-edge'],
    ['otel-collector-edge', 'ch-server'],
  ];

  for (const [service, nextService] of services) {
    const block = serviceBlock(compose, service, nextService);
    assert.ok(block, `${service} service block is missing`);
    assert.match(
      block,
      /CLICKSEC_RELEASE_REVISION: \$\{CLICKSEC_RELEASE_REVISION:-uncommitted\}/,
    );
    assert.match(
      block,
      /CLICKSEC_RELEASE_VERSION: \$\{CLICKSEC_RELEASE_VERSION:-development\}/,
    );
    assert.match(block, /CLICKSEC_SOURCE_URL: \$\{CLICKSEC_SOURCE_URL:-\}/);
  }
});

test('all ClickSec production images expose OCI revision and version labels', async () => {
  for (const path of [
    'docker/hyperdx/Dockerfile',
    'packages/api/Dockerfile',
    'docker/otel-collector/Dockerfile',
  ]) {
    const dockerfile = await read(path);
    assert.match(dockerfile, /ARG CLICKSEC_RELEASE_REVISION\n/);
    assert.match(dockerfile, /ARG CLICKSEC_RELEASE_VERSION\n/);
    assert.match(
      dockerfile,
      /org\.opencontainers\.image\.revision="\$\{CLICKSEC_RELEASE_REVISION\}"/,
    );
    assert.match(
      dockerfile,
      /org\.opencontainers\.image\.version="\$\{CLICKSEC_RELEASE_VERSION\}"/,
    );
    assert.match(
      dockerfile,
      /org\.opencontainers\.image\.source="\$\{CLICKSEC_SOURCE_URL\}"/,
    );
    // A build that does not name its source must still work.
    assert.match(dockerfile, /ARG CLICKSEC_SOURCE_URL=\n/);
  }
});

test('Yarn BuildKit caches are safe during parallel image builds', async () => {
  for (const path of [
    'docker/hyperdx/Dockerfile',
    'packages/api/Dockerfile',
    'packages/app/Dockerfile',
  ]) {
    const dockerfile = await read(path);
    const cacheMounts = dockerfile.match(
      /--mount=type=cache,target=\/root\/\.yarn\/berry\/cache[^ ]*/g,
    );

    assert.ok(cacheMounts?.length, `${path} has no Yarn cache mount`);
    for (const mount of cacheMounts) {
      assert.match(mount, /,sharing=locked$/);
    }
    assert.doesNotMatch(dockerfile, /yarn cache clean/);
  }
});
