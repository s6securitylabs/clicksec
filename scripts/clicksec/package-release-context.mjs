#!/usr/bin/env node
// Docker reads normal Git permissions from the archive; host sources stay private.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  verifyCandidateSources,
  verifyCandidateTopology,
} from '../ci/clicksec-isolated-candidate.mjs';
import { digest, sourceIdentity } from './packaged-collector-runtime.mjs';

export function packageContextEntries(entries) {
  return entries
    .filter(
      entry =>
        entry.path === 'LICENSE' ||
        entry.path === 'NOTICE' ||
        [
          'licenses/',
          'packages/otel-collector/',
          'docker/otel-collector/',
          'docker/offline-go/',
        ].some(prefix => entry.path.startsWith(prefix)),
    )
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function writePackageContext(root, output) {
  root = resolve(root);
  const manifestBytes = readFileSync(
    join(root, '.clicksec-candidate-manifest.json'),
  );
  const manifest = JSON.parse(manifestBytes);
  verifyCandidateSources(root, manifest);
  verifyCandidateTopology(root, manifest.topology);
  const entries = packageContextEntries(manifest.entries);
  assert.ok(
    entries.some(entry => entry.path === 'docker/otel-collector/Dockerfile'),
  );
  assert.ok(
    entries.every(entry => ['100644', '100755', '120000'].includes(entry.mode)),
  );
  const fd = openSync(output, 'wx', 0o600);
  const args = [
    '--create',
    '--file=-',
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '--mtime=@0',
    '--mode=u+rwX,go+rX',
    '--no-recursion',
    '--directory',
    root,
    '--null',
    '--verbatim-files-from',
    '--files-from=-',
  ];
  let result;
  try {
    result = spawnSync('tar', args, {
      input: Buffer.from(entries.map(entry => entry.path + '\0').join('')),
      stdio: ['pipe', fd, 'pipe'],
    });
  } finally {
    closeSync(fd);
  }
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr.toString());
  verifyCandidateSources(root, manifest);
  return {
    candidate: root,
    sourceManifestSha256: digest(manifestBytes),
    packageSourceIdentity: sourceIdentity(manifest.entries, 'package'),
    archiveSha256: digest(readFileSync(output)),
    entries,
    command: ['tar', ...args],
    normalization:
      'Normal source permissions in tar metadata only; no host chmod or source substitution.',
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert.ok(
    process.argv[2] && process.argv[3],
    'Usage: package-release-context <frozen-root> <new-context.tar>',
  );
  const output = resolve(process.argv[3]);
  const record = writePackageContext(process.argv[2], output);
  writeFileSync(output + '.json', JSON.stringify(record, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  process.stdout.write(
    JSON.stringify({
      status: 'passed',
      archive: output,
      sha256: record.archiveSha256,
    }) + '\n',
  );
}
