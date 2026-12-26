import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEPENDENTS,
  STAGES,
  findOutsideReaders,
  missingChecks,
  parseArgs,
  parseChanges,
  plan,
} from '../pr-check.mjs';
import { discoverPackages } from '../ratchet.mjs';

const yaml = createRequire(import.meta.url)('yaml');
const workflows = new URL('../../../.github/workflows/', import.meta.url);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const packages = ['api', 'app', 'cli', 'common-utils'];
const changed = (...names) => names.map(name => ({ name, deleted: false }));

test('arguments select a base and stages, and mistakes are refused', () => {
  assert.deepEqual(parseArgs([]), { base: 'origin/integration', only: STAGES });
  assert.deepEqual(parseArgs(['--base', 'HEAD^1', '--only', 'lint,test']), {
    base: 'HEAD^1',
    only: ['lint', 'test'],
  });
  for (const args of [['--only', 'tests'], ['--base'], ['--skip', 'lint']])
    assert.throws(() => parseArgs(args), /usage/);
});

test('changed names keep spaces and mark deletions', () => {
  assert.deepEqual(parseChanges('M\0a b.ts\0D\0old.ts\0'), [
    { name: 'a b.ts', deleted: false },
    { name: 'old.ts', deleted: true },
  ]);
  assert.deepEqual(parseChanges(''), []);
});

test('only changed packages are linted and tested', () => {
  const work = plan(
    changed('packages/api/src/a.ts', 'docs/readme.md'),
    packages,
  );
  assert.deepEqual(work.source, ['packages/api/src/a.ts', 'docs/readme.md']);
  assert.deepEqual([...work.lint], [['api', ['packages/api/src/a.ts']]]);
  assert.deepEqual([...work.tests], [['api', ['packages/api/src/a.ts']]]);
  assert.equal(work.sourceCheck, false);
});

test('a deleted file reaches no tool, but its package is tested in full', () => {
  const remove = name => plan([{ name, deleted: true }], packages);
  const work = remove('packages/app/src/a.ts');
  assert.deepEqual(work.source, []);
  assert.equal(work.lint.size, 0);
  assert.deepEqual([...work.tests], [['app', 'all']]);
  assert.equal(remove('packages/app/src/__tests__/a.test.ts').tests.size, 0);
  assert.deepEqual(
    [...remove('packages/app/src/__tests__/helper.ts').tests],
    [['app', 'all']],
  );
});

test('a renamed file counts as a deletion and an addition', () => {
  const changes = parseChanges(
    'D\0packages/api/src/old.ts\0A\0packages/api/src/new.ts\0',
  );
  const work = plan(changes, packages);
  assert.deepEqual([...work.lint], [['api', ['packages/api/src/new.ts']]]);
  assert.deepEqual([...work.tests], [['api', 'all']]);
});

test('a shared package change tests every package that depends on it', () => {
  const work = plan(changed('packages/common-utils/src/types.ts'), packages);
  assert.deepEqual(Object.fromEntries(work.tests), {
    'common-utils': ['packages/common-utils/src/types.ts'],
    api: 'all',
    app: 'all',
    cli: 'all',
  });
  const own = 'packages/common-utils/src/__tests__/types.test.ts';
  assert.deepEqual(
    [...plan(changed(own), packages).tests],
    [['common-utils', [own]]],
  );
});

test('the list of dependents matches the workspace package files', () => {
  const found = {};
  const directories = discoverPackages(root);
  for (const [name, directory] of directories) {
    const { dependencies, devDependencies } = JSON.parse(
      readFileSync(path.join(directory, 'package.json'), 'utf8'),
    );
    for (const dependency of Object.keys({
      ...dependencies,
      ...devDependencies,
    }))
      if (directories.has(dependency.replace('@hyperdx/', '')))
        (found[dependency.replace('@hyperdx/', '')] ??= []).push(name);
  }
  // pr-check.mjs says why the app's dependency on the API is left out.
  assert.deepEqual(found.api, ['app']);
  delete found.api;
  assert.deepEqual(DEPENDENTS, found);
});

test('data that tests read from disk runs the whole package', () => {
  const work = plan(
    changed(
      'packages/api/src/__tests__/__snapshots__/a.test.ts.snap',
      'packages/app/src/a.module.scss',
    ),
    packages,
  );
  assert.deepEqual([...work.tests], [['api', 'all']]);
});

test('a test that names a changed file outside its own src is run', () => {
  const reader = 'packages/api/src/pipelines/__tests__/config.test.ts';
  const sources = [
    {
      name: reader,
      text: "read(resolve(__dirname, '../../../../../docker/collector'))",
    },
    {
      name: 'packages/app/src/__tests__/page.test.tsx',
      text: "import Page from '../../pages/view/[id]'; import x from '../a';",
    },
  ];
  const find = name => Object.fromEntries(findOutsideReaders([name], sources));
  assert.deepEqual(find('docker/collector/config.yaml'), {
    api: new Set([reader]),
  });
  assert.deepEqual(find('packages/app/pages/view/[id].tsx'), {
    app: new Set(['packages/app/src/__tests__/page.test.tsx']),
  });
  assert.deepEqual(find('docker/collector-other/config.yaml'), {});
  assert.deepEqual(find('packages/app/src/a.ts'), {});
  assert.deepEqual(
    [...plan(changed('docker/collector/x.sql'), packages, sources).tests],
    [['api', [reader]]],
  );
});

test('a package that lost a check is reported, not skipped', () => {
  const scripts = { lint: 'eslint .', 'ci:unit': 'jest' };
  assert.deepEqual(
    missingChecks({ name: 'api', scripts, hasTsconfig: true }),
    [],
  );
  assert.deepEqual(
    missingChecks({ name: 'api', scripts: {}, hasTsconfig: false }),
    [
      'packages/api has no tsconfig.json',
      'packages/api has no lint',
      'packages/api has no ci:unit',
    ],
  );
  assert.deepEqual(
    missingChecks({ name: 'otel-collector', scripts: {}, hasTsconfig: false }),
    [],
  );
});

// Run the real script in a small repository. It must refuse these cases before
// it starts any tool.
test('an empty or unreadable comparison fails', t => {
  const repo = mkdtempSync(path.join(tmpdir(), 'pr-check-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, 'scripts/ci'), { recursive: true });
  for (const name of ['pr-check.mjs', 'ratchet.mjs'])
    cpSync(
      path.join(root, 'scripts/ci', name),
      path.join(repo, 'scripts/ci', name),
    );
  writeFileSync(path.join(repo, 'package.json'), '{"workspaces":[]}\n');
  const git = (...args) => {
    const result = spawnSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
      { cwd: repo, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  const check = base =>
    spawnSync(
      process.execPath,
      ['scripts/ci/pr-check.mjs', '--base', base, '--only', 'source'],
      { cwd: repo, encoding: 'utf8' },
    );
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  for (const [base, message] of [
    ['HEAD', /no changed files/],
    ['HEAD^1', /git merge-base HEAD\^1 HEAD failed/],
    ['origin/integration', /git merge-base .* failed/],
  ]) {
    const { status, stderr } = check(base);
    assert.equal(status, 1);
    assert.match(stderr, message);
  }
  // Commits with no shared history: git prints nothing, only an exit code.
  git('checkout', '-q', '--orphan', 'other');
  git('commit', '-q', '-m', 'unrelated');
  const unrelated = check('main');
  assert.equal(unrelated.status, 1);
  assert.match(unrelated.stderr, /history too shallow/);
});

test('package settings run every test in that package, in any order', () => {
  for (const config of ['jest.config.js', 'src/__mocks__/a.ts']) {
    const names = ['packages/api/src/a.ts', `packages/api/${config}`];
    for (const order of [names, [...names].reverse()])
      assert.deepEqual(
        [...plan(changed(...order), packages).tests],
        [['api', 'all']],
      );
  }
});

test('a change to the ESLint settings checks that they still load', () => {
  const configs = name => [...plan(changed(name), packages).lintConfigs];
  assert.deepEqual(configs('packages/api/eslint.config.mjs'), ['api']);
  assert.deepEqual(configs('eslint.clicksec-architecture.mjs'), packages);
  assert.deepEqual(configs('packages/api/src/a.ts'), []);
});

test('every file a Jest config loads runs that whole package', () => {
  const load = createRequire(import.meta.url);
  let checked = 0;
  for (const [pkg, directory] of discoverPackages(root)) {
    const file = readdirSync(directory).find(name =>
      /^jest\.config\.c?js$/.test(name),
    );
    if (!file) continue;
    const config = load(path.join(directory, file));
    const base = path.resolve(directory, config.rootDir ?? '.');
    const loaded = [
      ...(config.setupFiles ?? []),
      ...(config.setupFilesAfterEnv ?? []),
      ...Object.values(config.moduleNameMapper ?? {}),
      config.globalSetup,
      config.testEnvironment,
    ].filter(name => name?.startsWith('<rootDir>/') && !name.includes('$'));
    for (const name of loaded) {
      const target = path.relative(root, name.replace('<rootDir>', base));
      assert.equal(
        plan(changed(target), [...packages, 'hdx-eval']).tests.get(pkg),
        'all',
        `${target} is loaded by every test in ${pkg}`,
      );
      checked += 1;
    }
  }
  assert.ok(checked >= 8, `only ${checked} files found`);
});

test('shared settings run every test in every package', () => {
  for (const name of [
    'yarn.lock',
    'package.json',
    'tsconfig.base.json',
    'scripts/ci/jest-unit-policy.cjs',
    'scripts/ci/jest-timeout-guard.cjs',
    'scripts/ci/jest-api-environment.cjs',
  ])
    assert.deepEqual(
      [...plan(changed(name), packages).tests],
      packages.map(pkg => [pkg, 'all']),
    );
  assert.equal(plan(changed('yarn.lock'), packages).sourceCheck, true);
});

test('the one workflow stays read-only, secret-free and pinned', () => {
  assert.deepEqual(readdirSync(workflows), ['pr-check.yml']);
  const source = readFileSync(new URL('pr-check.yml', workflows), 'utf8');
  assert.doesNotMatch(source, /secrets\.|pull_request_target/);
  const workflow = yaml.parse(source);
  assert.deepEqual(Object.keys(workflow.on), ['pull_request']);
  assert.deepEqual(workflow.on.pull_request.branches, ['integration', 'main']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.concurrency['cancel-in-progress'], true);
  // Without the merge commit, HEAD^1 would hide all but the last commit.
  assert.match(source, /git rev-parse --verify HEAD\^2/);
  for (const job of Object.values(workflow.jobs)) {
    assert.ok(job['timeout-minutes'] <= 30);
    assert.equal(job.permissions, undefined);
    for (const { uses } of job.steps)
      if (uses) assert.match(uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
  }
});
