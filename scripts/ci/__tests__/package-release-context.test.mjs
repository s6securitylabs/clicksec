import assert from 'node:assert/strict';
import { test } from 'node:test';
import { packageContextEntries } from '../../clicksec/package-release-context.mjs';

test('normal Docker archive includes only frozen packaged sources and license', () => {
  const paths = [
    'packages/otel-collector/cmd/migrate/main.go',
    'docker/otel-collector/Dockerfile',
    'docker/offline-go/run.sh',
    'LICENSE',
    'NOTICE',
    'licenses/HyperDX-MIT.txt',
    'licenses/Apache-2.0.txt',
    'packages/api/src/config.ts',
    'packages/app/public/__ENV.js',
    '.env',
    '.clicksec-candidate-manifest.json',
    'node_modules/module/index.js',
  ];
  const entries = paths.map(path => ({ path, mode: '100644', sha256: path }));
  const before = structuredClone(entries);
  const selected = packageContextEntries(entries);
  assert.deepEqual(
    selected.map(entry => entry.path),
    paths.slice(0, 7).sort(),
  );
  assert.deepEqual(entries, before);
  for (const entry of selected) assert.equal(entry.sha256, entry.path);
});
