import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = path =>
  readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');

test('preview runtime keeps a fixed binary, argv, empty environment, and no shell', async () => {
  const source = await read('packages/api/src/pipelines/previewProcess.ts');

  assert.match(
    source,
    /PREVIEW_COLLECTOR_BINARY = '\/opt\/clicksec\/bin\/otelcol-hyperdx'/,
  );
  assert.match(
    source,
    /'--config=file:\/run\/clicksec-preview\/job\/config\.yaml'/,
  );
  assert.match(source, /env: \{\}/);
  assert.match(source, /shell: false/);
  assert.doesNotMatch(source, /exec(?:File|Sync)?\s*\(/);
});

test('preview image includes every local Collector module used by its builder config', async () => {
  const dockerfile = await read('packages/api/Dockerfile');
  const builderConfig = await read(
    'packages/otel-collector/builder-config.yaml',
  );

  assert.match(builderConfig, /path: \.\/connector\/clickseclifecycle/);
  assert.match(
    dockerfile,
    /COPY packages\/otel-collector\/connector\/ \.\/connector\//,
  );
});

test('preview admission pins the complete allowlist and exact ceilings', async () => {
  const source = await read('packages/api/src/pipelines/preview.ts');
  const graph = await read('packages/api/src/pipelines/previewGraph.ts');

  for (const exact of [
    'maxRecords: 100',
    'maxRecordBytes: 256 * 1024',
    'maxInputBytes: 2 * 1024 * 1024',
    'maxOutputBytes: 5 * 1024 * 1024',
    'maxDepth: 16',
    'maxDiffEntries: 256',
    'maxDiagnostics: 100',
    'timeoutMs: 10_000',
    'maxConcurrent: 1',
  ]) {
    assert.ok(source.includes(exact), `missing exact ceiling: ${exact}`);
  }
  for (const component of [
    'PREVIEW_RECEIVER_ID',
    'PREVIEW_EXPORTER_ID',
    'PREVIEW_SERVICE_PIPELINE_ID',
    'PREVIEW_MEMORY_LIMITER_CONFIG',
    'PREVIEW_BATCH_CONFIG',
  ]) {
    assert.ok(graph.includes(component), `missing allowlist: ${component}`);
  }
  assert.match(graph, /stableSerialize\(config\)\.includes\('\$\{'\)/);
});

test('preview Compose has no public port or Docker socket and stays resource bounded', async () => {
  const composeText = await read('docker-compose.reference.yml');
  const runner = composeText.match(
    /  clicksec-preview-runner:\n(?<service>[\s\S]*?)\n  otel-collector:/,
  )?.groups?.service;
  assert.ok(runner, 'preview runner service block is missing');
  for (const exact of [
    '      - node\n      - /app/packages/api/build/previewRunner.js',
    "    user: '1000:1000'",
    '    read_only: true',
    '    cap_drop:\n      - ALL',
    '    security_opt:\n      - no-new-privileges:true',
    '    pids_limit: 64',
    '    mem_limit: 256m',
    '    cpus: 0.5',
    '      - preview_runner',
    '      - /run/clicksec-preview:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000',
  ]) {
    assert.ok(runner.includes(exact), `missing runner boundary: ${exact}`);
  }
  assert.doesNotMatch(runner, /^    (ports|expose|volumes):/m);
  assert.doesNotMatch(runner, /docker\.sock/);
  assert.match(composeText, /networks:\n  preview_runner:\n    internal: true/);
});
