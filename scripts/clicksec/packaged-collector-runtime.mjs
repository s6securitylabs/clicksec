import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function sourceIdentity(entries, kind) {
  const prefixes =
    kind === 'package'
      ? [
          'packages/otel-collector/',
          'docker/otel-collector/',
          'docker/offline-go/',
        ]
      : ['packages/api/', 'packages/common-utils/'];
  const sources = entries.filter(
    entry =>
      prefixes.some(prefix => entry.path.startsWith(prefix)) ||
      ['LICENSE', 'package.json', 'yarn.lock'].includes(entry.path),
  );
  return digest(
    JSON.stringify(
      sources
        .map(({ path, mode, sha256 }) => ({ path, mode, sha256 }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    ),
  );
}
export async function verifyApiArtifacts(root, manifest, record) {
  assert.equal(
    record.sourceIdentity,
    sourceIdentity(manifest.entries, 'api'),
    'API build source identity mismatch',
  );
  const actual = {};
  const visit = async directory => {
    for (const entry of await readdir(join(root, directory), {
      withFileTypes: true,
    })) {
      const path = `${directory}/${entry.name}`;
      assert.ok(
        !entry.isSymbolicLink(),
        'Build artifacts must not escape candidate',
      );
      if (entry.isDirectory()) await visit(path);
      else {
        assert.ok(entry.isFile());
        actual[path] = digest(await readFile(join(root, path)));
      }
    }
  };
  for (const path of ['packages/api/build', 'packages/common-utils/dist'])
    await visit(path);
  assert.deepEqual(
    actual,
    record.artifacts,
    'Compiled API artifact bytes do not match recorded build',
  );
}
export function assertOtlpAccepted(body) {
  const count = body.partialSuccess?.rejectedLogRecords ?? 0;
  assert.match(
    String(count),
    /^(0|[1-9]\d*)$/u,
    'Malformed OTLP rejection count',
  );
  assert.equal(String(count), '0', 'Collector partially rejected the request');
}
export async function executeDocker(execute, args, redact) {
  try {
    const result = await execute('docker', args, {
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return (result.stdout + (args[0] === 'logs' ? result.stderr : '')).trim();
  } catch (error) {
    throw new Error(redact(error.message));
  }
}
export async function drainCleanup(actions) {
  const errors = [];
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      'Owned proof cleanup/evidence operations failed',
    );
}
