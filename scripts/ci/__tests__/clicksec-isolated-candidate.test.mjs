import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  createCandidate,
  excludedCandidateSource,
  verifyCandidateSources,
  verifyCandidateTopology,
} from '../clicksec-isolated-candidate.mjs';

const file = (path, bytes) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
};
const pkg = (path, data) =>
  file(join(path, 'package.json'), JSON.stringify(data));
const git = (root, ...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const fixture = t => {
  const base = mkdtempSync(join(tmpdir(), 'clicksec-candidate-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'source');
  mkdirSync(root);
  pkg(root, {
    name: 'root',
    packageManager: 'yarn@4.13.0',
    workspaces: ['packages/*'],
  });
  pkg(join(root, 'packages/app'), {
    name: '@hyperdx/app',
    main: 'index.js',
    devDependencies: { '@storybook/nextjs': '^10.1.4' },
  });
  pkg(join(root, 'packages/common-utils'), {
    name: '@hyperdx/common-utils',
    main: 'index.js',
  });
  file(
    join(root, 'packages/common-utils/index.js'),
    'module.exports="candidate";',
  );
  file(join(root, '.env'), 'SYNTHETIC_TEST_DEFAULT=yes\n');
  file(join(root, '.gitattributes'), '.env export-ignore\n');
  file(join(root, '.gitignore'), 'node_modules/\n');
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Candidate Test');
  git(root, 'config', 'user.email', 'candidate@example.test');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'fixture');
  pkg(join(root, 'node_modules/jest'), { name: 'jest', version: '30.2.0' });
  pkg(join(root, 'packages/app/node_modules/@storybook/nextjs'), {
    name: '@storybook/nextjs',
    version: '10.1.4',
  });
  file(
    join(root, 'node_modules/external/index.js'),
    'module.exports=require("@hyperdx/common-utils");',
  );
  pkg(join(root, 'node_modules/external'), {
    name: 'external',
    version: '1.0.0',
    main: 'index.js',
  });
  mkdirSync(join(root, 'node_modules/@hyperdx'));
  symlinkSync(
    join(root, 'packages/common-utils'),
    join(root, 'node_modules/@hyperdx/common-utils'),
  );
  file(
    join(root, 'node_modules/.yarn-state.yml'),
    '__metadata:\n  version: 1\n  nmMode: classic\n',
  );
  file(
    join(root, '.yarn/install-state.gz'),
    Buffer.from('synthetic metadata byte control'),
  );
  return { root, destination: join(base, 'candidate') };
};

test('exact allowed git blobs preserve app topology while denied env blobs are never requested', t => {
  const { root, destination } = fixture(t);
  const deniedBlob = git(root, 'rev-parse', 'HEAD:.env');
  // Remove this unit fixture's synthetic object: any content request would fail.
  rmSync(
    join(root, '.git/objects', deniedBlob.slice(0, 2), deniedBlob.slice(2)),
  );
  const manifest = createCandidate({ root, destination });
  assert.equal(existsSync(join(destination, '.env')), false);
  assert.deepEqual(manifest.excludedSourcePaths, ['.env']);
  assert.ok(!manifest.entries.some(entry => entry.path === '.env'));
  assert.equal(
    readFileSync(join(destination, '.gitattributes'), 'utf8'),
    '.env export-ignore\n',
  );
  assert.ok(
    manifest.topology.entries.find(
      entry =>
        entry.name === '@storybook/nextjs' &&
        entry.scope === 'packages/app' &&
        entry.version === '10.1.4',
    ),
  );
  assert.equal(verifyCandidateSources(destination, manifest), true);
  assert.equal(verifyCandidateTopology(destination, manifest.topology), true);
});

test('denied paths fail before overlay or source verification content reads', t => {
  const { root, destination } = fixture(t);
  for (const path of [
    '.env.missing',
    'packages/app/.env.test',
    'independent-acceptance/data.json',
    '.aws/credentials',
    '.ssh/id_ed25519',
    'state/keystore/recipient.json',
    'private/live.json',
    'credentials/config.json',
    'secrets/access.json',
    'tls/server.key',
    'tls/client.p12',
    '.env.example',
  ]) {
    assert.equal(excludedCandidateSource(path), true);
    assert.throws(
      () => createCandidate({ root, destination, overlays: [path] }),
      /Denied candidate overlay before content read/u,
    );
    assert.equal(existsSync(destination), false);
    assert.throws(
      () =>
        verifyCandidateSources('/nonexistent-unit-candidate', {
          entries: [{ path }],
        }),
      /Denied candidate source before content read/u,
    );
  }
  assert.equal(
    excludedCandidateSource('packages/app/src/environment.ts'),
    false,
  );
  for (const path of [
    'packages/api/src/pipelines/secrets.ts',
    'packages/api/src/config.ts',
    'packages/api/src/middleware/auth.ts',
  ])
    assert.equal(excludedCandidateSource(path), false);
});

test('credential blobs are excluded from the batch before content access', t => {
  const { root, destination } = fixture(t);
  const denied = [
    'state/keystore/recipient.json',
    'credentials/config.json',
    'tls/server.key',
    'independent-acceptance/result.json',
  ];
  for (const path of denied)
    file(join(root, path), `synthetic excluded fixture: ${path}`);
  git(root, 'add', ...denied);
  git(root, 'commit', '-qm', 'Excluded synthetic credential path controls');
  for (const path of denied) {
    const blob = git(root, 'rev-parse', `HEAD:${path}`);
    rmSync(join(root, '.git/objects', blob.slice(0, 2), blob.slice(2)));
  }
  const manifest = createCandidate({ root, destination });
  for (const path of denied) {
    assert.ok(manifest.excludedSourcePaths.includes(path));
    assert.equal(existsSync(join(destination, path)), false);
  }
});

test('an approved evidence root named private does not classify ordinary source as private data', t => {
  const { root, destination } = fixture(t);
  const evidence = join(dirname(destination), 'private', 'candidate');
  mkdirSync(dirname(evidence));
  const manifest = createCandidate({ root, destination: evidence });
  assert.ok(manifest.entries.some(entry => entry.path === 'package.json'));
  assert.equal(excludedCandidateSource('private/live.json'), true);
});

test('source ancestor aliases are rejected before touching even a missing payload', t => {
  const { root, destination } = fixture(t);
  const outside = join(root, 'unit-only-directory');
  mkdirSync(outside);
  symlinkSync(outside, join(root, 'alias'));
  assert.throws(
    () =>
      createCandidate({
        root,
        destination,
        overlays: ['alias/missing-payload.json'],
      }),
    /source ancestors must not be symlinks/u,
  );
  const verified = join(dirname(destination), 'verification-candidate');
  const manifest = createCandidate({ root, destination: verified });
  mkdirSync(join(verified, 'unit-only-directory'));
  symlinkSync(join(verified, 'unit-only-directory'), join(verified, 'alias'));
  manifest.entries.push({
    path: 'alias/missing-payload.json',
    mode: '100644',
    sha256: 'not-read',
  });
  assert.throws(
    () => verifyCandidateSources(verified, manifest),
    /source ancestors must not be symlinks/u,
  );
  const rootAlias = join(dirname(destination), 'root-alias');
  symlinkSync(root, rootAlias);
  assert.throws(
    () =>
      createCandidate({
        root: rootAlias,
        destination: join(dirname(destination), 'root-alias-candidate'),
      }),
    /symlinked source root before content read/u,
  );
});

test('missing app-local dependency is rejected before an expensive build', t => {
  const { root, destination } = fixture(t);
  const manifest = createCandidate({ root, destination });
  rmSync(join(destination, 'packages/app/node_modules/@storybook/nextjs'));
  assert.throws(
    () => verifyCandidateTopology(destination, manifest.topology),
    /dependency missing or changed: packages\/app\/@storybook\/nextjs/u,
  );
});

test('dirty original workspace aliases cannot silently escape the candidate', t => {
  const { root, destination } = fixture(t);
  const manifest = createCandidate({ root, destination });
  rmSync(join(destination, 'node_modules/@hyperdx/common-utils'));
  symlinkSync(
    join(root, 'packages/common-utils'),
    join(destination, 'node_modules/@hyperdx/common-utils'),
  );
  assert.throws(
    () => verifyCandidateTopology(destination, manifest.topology),
    /dependency missing or changed/u,
  );
});

test('external installed dependencies resolve workspace imports to copied source', t => {
  const { root, destination } = fixture(t);
  const manifest = createCandidate({ root, destination });
  file(
    join(root, 'packages/common-utils/index.js'),
    'module.exports="unrelated dirty original";',
  );
  const output = execFileSync(
    process.execPath,
    [
      '--require',
      manifest.resolutionGuard.path,
      '-e',
      'console.log(require("external"))',
    ],
    {
      cwd: destination,
      encoding: 'utf8',
      // Fixture subprocesses must load only their own candidate's guard.
      env: { ...process.env, NODE_OPTIONS: '' },
    },
  );
  assert.equal(output.trim(), 'candidate');
});

test('explicit CJS lookup paths preserve candidate conditional exports', t => {
  const { root, destination } = fixture(t);
  pkg(join(root, 'packages/common-utils'), {
    name: '@hyperdx/common-utils',
    exports: { '.': { require: './index.cjs', import: './index.mjs' } },
  });
  file(
    join(root, 'packages/common-utils/index.cjs'),
    'module.exports="candidate-cjs";',
  );
  file(
    join(root, 'packages/common-utils/index.mjs'),
    'export default "candidate-esm";',
  );
  git(root, 'add', 'packages/common-utils');
  git(root, 'commit', '-qm', 'Conditional workspace exports fixture');
  file(
    join(root, 'node_modules/external/index.js'),
    'module.exports=[require("@hyperdx/common-utils"),require(require.resolve("@hyperdx/common-utils",{paths:[__dirname]}))];',
  );
  const manifest = createCandidate({ root, destination });
  file(
    join(root, 'packages/common-utils/index.cjs'),
    'module.exports="dirty-cjs";',
  );
  const output = execFileSync(
    process.execPath,
    [
      '--require',
      manifest.resolutionGuard.path,
      '-e',
      'console.log(JSON.stringify(require("external")))',
    ],
    {
      cwd: destination,
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '' },
    },
  );
  assert.deepEqual(JSON.parse(output), ['candidate-cjs', 'candidate-cjs']);
});

test('ESM workspace exports and subpaths from shared dependencies stay in candidate', t => {
  const { root, destination } = fixture(t);
  pkg(join(root, 'packages/common-utils'), {
    name: '@hyperdx/common-utils',
    type: 'module',
    exports: { '.': './index.mjs', './subpath': './subpath.mjs' },
  });
  file(
    join(root, 'packages/common-utils/index.mjs'),
    'export default "candidate";',
  );
  file(
    join(root, 'packages/common-utils/subpath.mjs'),
    'export default "subpath";',
  );
  git(root, 'add', 'packages/common-utils');
  git(root, 'commit', '-qm', 'ESM workspace fixture');
  pkg(join(root, 'node_modules/external-esm'), {
    name: 'external-esm',
    version: '1.0.0',
    type: 'module',
    exports: './index.mjs',
  });
  file(
    join(root, 'node_modules/external-esm/index.mjs'),
    'import value from "@hyperdx/common-utils"; import subpath from "@hyperdx/common-utils/subpath"; export default value + ":" + subpath;',
  );
  const manifest = createCandidate({ root, destination });
  file(
    join(root, 'packages/common-utils/index.mjs'),
    'export default "dirty";',
  );
  file(
    join(root, 'packages/common-utils/subpath.mjs'),
    'export default "dirty";',
  );
  const output = execFileSync(
    process.execPath,
    [
      '--require',
      manifest.resolutionGuard.path,
      '--input-type=module',
      '-e',
      'import value from "external-esm"; console.log(value);',
    ],
    {
      cwd: destination,
      encoding: 'utf8',
      // Fixture subprocesses must load only their own candidate's guard.
      env: { ...process.env, NODE_OPTIONS: '' },
    },
  );
  assert.equal(output.trim(), 'candidate:subpath');
});

test('workspace guard composes with a framework async ESM loader', t => {
  const { root, destination } = fixture(t);
  pkg(join(root, 'packages/common-utils'), {
    name: '@hyperdx/common-utils',
    type: 'module',
    exports: { '.': './index.mjs' },
  });
  file(
    join(root, 'packages/common-utils/index.mjs'),
    'export default "candidate";',
  );
  git(root, 'add', 'packages/common-utils');
  git(root, 'commit', '-qm', 'Async loader workspace fixture');
  pkg(join(root, 'node_modules/external-loader'), {
    name: 'external-loader',
    version: '1.0.0',
    type: 'module',
    exports: './index.mjs',
  });
  file(
    join(root, 'node_modules/external-loader/index.mjs'),
    `import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(
  'export async function resolve(request, context, nextResolve) { return nextResolve(request, context); }'
), import.meta.url);
const { default: value } = await import('@hyperdx/common-utils');
export default value;
`,
  );
  const manifest = createCandidate({ root, destination });
  file(
    join(root, 'packages/common-utils/index.mjs'),
    'export default "dirty-original";',
  );
  const output = execFileSync(
    process.execPath,
    [
      '--require',
      manifest.resolutionGuard.path,
      '--input-type=module',
      '-e',
      'import value from "external-loader"; console.log(value);',
    ],
    {
      cwd: destination,
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '' },
    },
  );
  assert.equal(output.trim(), 'candidate');
});

test('resolution guard drift is rejected as candidate source drift', t => {
  const { root, destination } = fixture(t);
  const manifest = createCandidate({ root, destination });
  file(manifest.resolutionGuard.path, '// disabled guard');
  assert.throws(
    () => verifyCandidateSources(destination, manifest),
    /resolution guard missing or changed/u,
  );
});

test('a symlinked destination ancestor cannot put candidate inside source', t => {
  const { root } = fixture(t);
  const alias = join(root, '..', 'alias');
  symlinkSync(root, alias);
  assert.throws(
    () =>
      createCandidate({ root, destination: join(alias, 'nested/candidate') }),
    /physical destination must be outside canonical source/u,
  );
});

test('dependency manifest drift and source drift remain visible', t => {
  const { root, destination } = fixture(t);
  const manifest = createCandidate({ root, destination });
  pkg(join(root, 'packages/app/node_modules/@storybook/nextjs'), {
    name: '@storybook/nextjs',
    version: '10.2.0',
  });
  assert.throws(
    () => verifyCandidateTopology(destination, manifest.topology),
    /dependency manifest changed/u,
  );
  file(join(destination, 'packages/common-utils/index.js'), 'changed');
  assert.throws(
    () => verifyCandidateSources(destination, manifest),
    /Candidate source changed/u,
  );
});

test('only explicitly selected worktree overlays enter the candidate', t => {
  const { root, destination } = fixture(t);
  file(
    join(root, 'packages/common-utils/index.js'),
    'module.exports="selected";',
  );
  file(join(root, 'unrelated-dirty.txt'), 'preserve');
  const manifest = createCandidate({
    root,
    destination,
    overlays: ['packages/common-utils/index.js'],
  });
  assert.equal(
    readFileSync(join(destination, 'packages/common-utils/index.js'), 'utf8'),
    'module.exports="selected";',
  );
  assert.ok(
    !manifest.entries.some(entry => entry.path === 'unrelated-dirty.txt'),
  );
});

test('retained candidates are never replaced and escaping overlays are refused', t => {
  const { root, destination } = fixture(t);
  createCandidate({ root, destination });
  assert.throws(
    () => createCandidate({ root, destination }),
    /already exists/u,
  );
  assert.throws(
    () =>
      createCandidate({
        root,
        destination: `${destination}-other`,
        overlays: ['../outside'],
      }),
    /escapes project root/u,
  );
});

test('physical source overlays cannot escape through a canonical-directory symlink', t => {
  const { root, destination } = fixture(t);
  const outside = join(root, '..', 'outside');
  mkdirSync(outside);
  file(
    join(outside, 'fixture.txt'),
    'outside source must never enter candidate',
  );
  symlinkSync(outside, join(root, 'escape'));
  assert.throws(
    () =>
      createCandidate({ root, destination, overlays: ['escape/fixture.txt'] }),
    /escapes project root/u,
  );
});

test('missing required Yarn state fails candidate preflight before command launch', t => {
  const { root, destination } = fixture(t);
  const manifest = createCandidate({ root, destination });
  rmSync(join(destination, 'node_modules/.yarn-state.yml'), { force: true });
  assert.throws(
    () => verifyCandidateTopology(destination, manifest.topology),
    /package-manager metadata missing or changed/u,
  );
});

test('project-pinned Yarn metadata is copied exactly and bound to pre/post hashes', t => {
  const { root, destination } = fixture(t);
  const manifest = createCandidate({ root, destination });
  for (const path of [
    'node_modules/.yarn-state.yml',
    '.yarn/install-state.gz',
  ]) {
    assert.deepEqual(
      readFileSync(join(destination, path)),
      readFileSync(join(root, path)),
    );
    assert.ok(
      manifest.topology.packageManagerMetadata.find(
        entry => entry.path === path && entry.sha256,
      ),
    );
  }
  assert.equal(verifyCandidateTopology(destination, manifest.topology), true);
  file(join(destination, 'node_modules/.yarn-state.yml'), 'changed Yarn state');
  assert.throws(
    () => verifyCandidateTopology(destination, manifest.topology),
    /package-manager metadata missing or changed/u,
  );
});
