import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

test('preview Collector stages every maintained module required by the shared builder manifest', () => {
  const manifest = readFileSync(
    'packages/otel-collector/builder-config.yaml',
    'utf8',
  );
  const dockerfile = readFileSync('packages/api/Dockerfile', 'utf8');
  const stage = dockerfile
    .split(' AS preview-collector-builder\n')[1]
    .split('\nFROM ')[0];
  const beforeGeneration = stage.slice(
    0,
    stage.indexOf('ocb --config=builder-config.yaml --skip-compilation'),
  );
  const copies = [...beforeGeneration.matchAll(/^COPY (\S+) (\S+)$/gm)];
  const modules = new Set(
    [...manifest.matchAll(/^    path: \.\/(.+)$/gm)].map(match => match[1]),
  );

  for (const module of modules) {
    // The exporter is generated from authenticated upstream source. Local
    // maintained modules instead need their actual source in the build stage.
    const local = path.join('packages/otel-collector', module);
    if (!existsSync(path.join(local, 'go.mod'))) continue;
    const available = copies.some(([, source, destination]) => {
      const target = path.posix.normalize(destination);
      const relative = path.posix.relative(target, module);
      return (
        !relative.startsWith('..') &&
        !path.posix.isAbsolute(relative) &&
        existsSync(path.join(source, relative, 'go.mod'))
      );
    });
    assert.ok(available, `preview build is missing maintained module ${module}`);
  }
});

test('preview verifies the same shared Collector module graph as the maintained build', () => {
  const pins = file => {
    const source = readFileSync(file, 'utf8');
    const match = source.match(
      /patch-dependencies\.sh \/build\/output \/run-go\.sh collector\s+\\\s+([a-f0-9]{64})\s+\\\s+([a-f0-9]{64})/,
    );
    assert.ok(match, `${file} must keep the module and checksum gates`);
    return match.slice(1);
  };
  assert.deepEqual(
    pins('packages/api/Dockerfile'),
    pins('docker/otel-collector/Dockerfile'),
  );
});
