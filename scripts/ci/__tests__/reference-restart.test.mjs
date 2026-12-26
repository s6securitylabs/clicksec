import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const compose = readFileSync('docker-compose.reference.yml', 'utf8');
const appDockerfile = readFileSync('docker/hyperdx/Dockerfile', 'utf8');
const service = name =>
  compose.match(
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z]|^volumes:)`, 'm'),
  )?.[1];

test('reference workloads recover after guest reboot without shell intervention', () => {
  for (const name of [
    'app',
    'db',
    'ch-server',
    'rustfs',
    'otel-collector',
    'otel-collector-edge',
    'clicksec-preview-runner',
  ]) {
    assert.match(service(name) ?? '', /^    restart: unless-stopped$/m, name);
  }
});

test('collectors wait for ClickHouse and application health before startup', () => {
  for (const name of ['otel-collector', 'otel-collector-edge']) {
    assert.match(
      service(name) ?? '',
      /^    depends_on:\n      ch-server:\n        condition: service_healthy\n      app:\n        condition: service_healthy$/m,
      name,
    );
  }
});

test('application health follows the configured API port', () => {
  assert.match(
    appDockerfile,
    /process\.env\.HYPERDX_API_PORT\s*\|\|\s*8000/,
  );
});

test('one-shot database initialization remains one-shot', () => {
  assert.match(service('reference-mongo-init') ?? '', /^    restart: 'no'$/m);
  assert.match(service('lakekeeper-migrate') ?? '', /^    restart: 'no'$/m);
});

test('application stop signals reach the API and its graceful drain can finish', () => {
  const app = service('app') ?? '';
  assert.match(app, /^    init: true$/m);
  const grace = app.match(/^    stop_grace_period: (\d+)s$/m);
  assert.ok(grace, 'app needs an explicit stop_grace_period');
  // HTTP drain (10s) plus bounded background worker drain (7s).
  assert.ok(Number(grace[1]) >= 20, `stop_grace_period ${grace[1]}s is too short`);
  const entry = readFileSync('docker/hyperdx/entry.prod.sh', 'utf8');
  assert.match(entry, /^exec \.\/node_modules\/\.bin\/concurrently \\$/m);
});
