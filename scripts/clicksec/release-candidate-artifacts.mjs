import assert from 'node:assert/strict';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { digest } from './packaged-collector-runtime.mjs';

export function appSourceIdentity(entries) {
  return digest(
    JSON.stringify(
      entries
        .filter(
          entry =>
            ['packages/app/', 'packages/common-utils/'].some(prefix =>
              entry.path.startsWith(prefix),
            ) ||
            ['package.json', 'yarn.lock', 'CHANGELOG.md'].includes(entry.path),
        )
        .map(({ path, mode, sha256 }) => ({ path, mode, sha256 }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    ),
  );
}

export async function artifactHashes(root, directories) {
  const artifacts = {};
  const rootStat = await lstat(root);
  assert.ok(
    rootStat.isDirectory() && !rootStat.isSymbolicLink(),
    'Artifact root must be a real directory',
  );
  for (const directory of directories) {
    assert.ok(
      !isAbsolute(directory) && !directory.split('/').includes('..'),
      'Artifact directories must stay inside candidate',
    );
    let path = root;
    for (const part of directory.split('/')) {
      path = join(path, part);
      const stat = await lstat(path);
      assert.ok(
        stat.isDirectory() && !stat.isSymbolicLink(),
        'Artifact directory ancestors must not be symlinks',
      );
    }
  }
  const visit = async directory => {
    for (const entry of await readdir(join(root, directory), {
      withFileTypes: true,
    })) {
      const path = `${directory}/${entry.name}`;
      assert.ok(!entry.isSymbolicLink(), 'Artifact symlinks are not admitted');
      // Build cache and runtime trace do not form the executable package.
      if (
        path === 'packages/app/.next/cache' ||
        path === 'packages/app/.next/trace' ||
        path === 'packages/app/.next/trace-build' ||
        path === 'packages/app/public/__ENV.js'
      )
        continue;
      if (entry.isDirectory()) await visit(path);
      else {
        assert.ok(entry.isFile());
        artifacts[path] = digest(await readFile(join(root, path)));
      }
    }
  };
  for (const directory of directories) await visit(directory);
  return artifacts;
}

export async function verifyAppArtifacts(root, manifest, record) {
  assert.equal(
    record.sourceIdentity,
    appSourceIdentity(manifest.entries),
    'App source identity mismatch',
  );
  assert.deepEqual(
    await artifactHashes(root, ['packages/app/.next', 'packages/app/public']),
    record.artifacts,
    'App build artifact bytes changed',
  );
  assert.ok(
    record.artifacts['packages/app/.next/BUILD_ID'],
    'Production Next build required',
  );
}
