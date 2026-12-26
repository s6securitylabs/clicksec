import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const resolver = path.resolve(
  'docker/otel-collector/resolve-gateway-incarnation.sh',
);

test('default gateway incarnation survives a supervisor restart', t => {
  const state = mkdtempSync(path.join(tmpdir(), 'clicksec-incarnation-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const run = () =>
    execFileSync('sh', [resolver, 'gateway-a', state], {
      encoding: 'utf8',
    }).trim();
  const first = run();
  const restarted = run();
  assert.match(first, /^gateway-a-[a-f0-9]{32}$/u);
  assert.equal(restarted, first);
});
