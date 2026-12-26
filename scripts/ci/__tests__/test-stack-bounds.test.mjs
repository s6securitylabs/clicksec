import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Integration and e2e stacks run under scripts/test-environment.py, which caps
// every container at 512 PIDs and disables restarts. These tests keep the
// test services able to start and stay up inside those bounds.
//
// ClickHouse 26.5 defaults background_schedule_pool_size to 512 and aborts at
// startup under that cap ("Couldn't get 512 threads from global thread
// pool"), so integration and e2e stacks must load the test thread bounds.

const BOUNDS = 'docker/clickhouse/test/thread-bounds.xml';
const LAUNCHER_PID_LIMIT = 512;

const setting = (xml, name) => {
  const match = xml.match(new RegExp(`<${name}>(\\d+)</${name}>`));
  assert.ok(match, `${BOUNDS} must set ${name}`);
  return Number(match[1]);
};

test('the launcher still caps test containers at 512 PIDs', () => {
  assert.match(
    readFileSync('scripts/test-environment.py', 'utf8'),
    /pids_limit=min\(512, pids\)/,
  );
});

test('test ClickHouse thread pools fit well under the launcher PID cap', () => {
  // Ignore commented-out settings.
  const xml = readFileSync(BOUNDS, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const schedulePools =
    setting(xml, 'background_schedule_pool_size') +
    setting(xml, 'background_buffer_flush_schedule_pool_size') +
    setting(xml, 'background_message_broker_schedule_pool_size') +
    setting(xml, 'background_distributed_schedule_pool_size');
  const globalPool = setting(xml, 'max_thread_pool_size');
  // The schedule pools borrow from the global pool, which must also leave
  // room for query, merge and server threads inside the cap.
  assert.ok(
    schedulePools * 4 <= globalPool,
    `${schedulePools} vs ${globalPool}`,
  );
  assert.ok(globalPool <= LAUNCHER_PID_LIMIT / 2, `global pool ${globalPool}`);
});

test('CI and e2e ClickHouse services load the test thread bounds read-only', () => {
  for (const [path, prefix] of [
    ['docker-compose.ci.yml', './docker/clickhouse'],
    [
      'packages/app/tests/e2e/docker-compose.yml',
      '../../../../docker/clickhouse',
    ],
  ]) {
    assert.ok(
      readFileSync(path, 'utf8').includes(
        `- ${prefix}/test/thread-bounds.xml:/etc/clickhouse-server/config.d/thread-bounds.xml:ro`,
      ),
      `${path} must mount ${BOUNDS}`,
    );
  }
});

// The collector's schema seed pings ClickHouse once and exits on failure, and
// the launcher sets restart: no, so the CI collector must wait for health.
test('the CI collector starts only after ClickHouse is healthy', () => {
  const compose = readFileSync('docker-compose.ci.yml', 'utf8');
  const service = name =>
    compose.split(new RegExp(`^  ${name}:$`, 'm'))[1].split(/^  \S/m)[0];
  assert.match(
    service('otel-collector'),
    /depends_on:\n\s+ch-server:\n\s+condition: service_healthy\n/,
  );
  assert.match(service('ch-server'), /healthcheck:\n\s+test:[\s\S]*\/ping/);
});

test('deployed configurations do not load the test thread bounds', () => {
  for (const path of [
    'docker-compose.yml',
    'docker-compose.reference.yml',
    'docker/hyperdx/Dockerfile',
    'docker/clickhouse/Dockerfile.clicksec',
  ])
    assert.ok(
      !readFileSync(path, 'utf8').includes('thread-bounds.xml'),
      `${path} must not load test-only bounds`,
    );
});

// The integration suite creates hundreds of collections and indexes. Under
// Docker's default 1024 open files, WiredTiger aborts the test MongoDB with
// EMFILE partway through, and every later suite fails to connect.
test('CI and e2e MongoDB services raise the open-file limit', () => {
  for (const path of [
    'docker-compose.ci.yml',
    'packages/app/tests/e2e/docker-compose.yml',
  ]) {
    const db = readFileSync(path, 'utf8')
      .split(/^ {2}db:$/m)[1]
      .split(/^ {2}\S/m)[0];
    assert.match(
      db,
      /ulimits:\n\s+nofile:\n\s+soft: 64000\n\s+hard: 64000\n/,
      `${path} db service`,
    );
  }
});
