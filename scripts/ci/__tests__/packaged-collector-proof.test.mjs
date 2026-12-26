import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../../clicksec/__tests__/packaged-collector-accounting.test.mjs';
import {
  assertOtlpAccepted,
  drainCleanup,
  executeDocker,
  sourceIdentity,
} from '../../clicksec/packaged-collector-runtime.mjs';

test('Docker errors redact command secrets and log collection retains stderr', async () => {
  const secret = 'synthetic-test-secret';
  await assert.rejects(
    executeDocker(
      async () => {
        throw new Error(`docker run -e OTLP_AUTH_TOKEN=${secret}`);
      },
      [],
      value => value.replaceAll(secret, '<private>'),
    ),
    error => !String(error).includes(secret),
  );
  assert.equal(
    await executeDocker(
      async () => ({ stdout: 'stdout\n', stderr: 'stderr\n' }),
      ['logs', 'owned'],
      value => value,
    ),
    'stdout\nstderr',
  );
});

test('OTLP accepts protobuf JSON string zero and refuses nonzero or malformed counts', () => {
  for (const count of [0, '0'])
    assertOtlpAccepted({ partialSuccess: { rejectedLogRecords: count } });
  assertOtlpAccepted({});
  for (const count of [1, '1', -1, 'bad', false, '0.0'])
    assert.throws(() =>
      assertOtlpAccepted({ partialSuccess: { rejectedLogRecords: count } }),
    );
});

test('cleanup attempts every owned action despite failed evidence or absent resources', async () => {
  const visited = [];
  await assert.rejects(
    drainCleanup([
      async () => {
        visited.push('evidence');
        throw new Error('write failure');
      },
      async () => {
        visited.push('absent collector');
        throw new Error('absent');
      },
      async () => {
        visited.push('remaining containers');
      },
      async () => {
        visited.push('network and volume');
      },
    ]),
    AggregateError,
  );
  assert.deepEqual(visited, [
    'evidence',
    'absent collector',
    'remaining containers',
    'network and volume',
  ]);
});

test('source fingerprint ignores unrelated overlays and binds physical package modes and bytes', () => {
  const entry = {
    path: 'docker/otel-collector/Dockerfile',
    mode: '100644',
    sha256: 'a',
  };
  const expected = sourceIdentity([entry], 'package');
  assert.equal(
    expected,
    sourceIdentity(
      [entry, { path: 'docs/unrelated.md', mode: '100644', sha256: 'b' }],
      'package',
    ),
  );
  assert.notEqual(
    expected,
    sourceIdentity([{ ...entry, sha256: 'b' }], 'package'),
  );
  assert.notEqual(
    expected,
    sourceIdentity([{ ...entry, mode: '100755' }], 'package'),
  );
});
