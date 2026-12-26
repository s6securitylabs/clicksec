#!/usr/bin/env node
/**
 * The pull request check. The GitHub workflow runs this file and nothing else,
 * so the same check can be run here: `make pr-check`.
 *
 *   source  the pre-commit source check, on every changed file
 *   types   a full `tsc --noEmit` for every workspace package
 *   lint    the two lint ratchets, then ESLint errors in each changed file
 *   test    the scripts/ci tests, then Jest tests related to the changed files
 *
 * Every stage runs even when an earlier one fails, so one run shows everything
 * there is to fix. Lint covers changed files because whole-package lint already
 * fails on code that predates this check; `make ci-lint` runs that. Integration,
 * browser, collector and image tests are not here: run `make ci-int`,
 * `make ci-int-fixtures`, `make e2e`,
 * `go test ./...` in packages/otel-collector, the image builds and
 * scripts/ci/smoke-all-in-one.sh by hand.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverPackages } from './ratchet.mjs';

export const STAGES = ['source', 'types', 'lint', 'test'];
const USAGE = `usage: pr-check.mjs [--base <commit>] [--only ${STAGES.join(',')}]`;

// A change to one of these can alter any package, so all of them are tested.
const AFFECTS_EVERY_PACKAGE =
  /^(?:package\.json|yarn\.lock|\.nvmrc|\.yarnrc\.yml|\.yarn\/.*|nx\.json|tsconfig\.base\.json|scripts\/ci\/jest-[^/]*\.cjs)$/;
// Old code does not pass ESLint everywhere, so a change to these settings cannot
// lint every file. It checks that ESLint still accepts them for each package.
const LINT_CONFIG =
  /^(?:package\.json|yarn\.lock|eslint\.[^/]*|packages\/([^/]+)\/eslint\.config\.mjs)$/;
// Jest cannot trace these to particular tests, so the whole package runs.
const PACKAGE_CONFIG =
  /^(?:package\.json|tsconfig[^/]*\.json|tsup\.config\.ts|jest\.[^/]*|global-setup\.js|\.env\.test|scripts\/jest-[^/]*|src\/setupTests\.tsx|src\/testTimeoutGuard\.ts|src\/(?:.*\/)?__mocks__\/.*)$/;
// The other packages load what common-utils builds into dist/, and Jest cannot
// trace a built file back to its source. So a change there runs all of their
// tests. (The app also lists the API as a dependency, but only one Next route
// loads the API's build, and no unit test does.)
export const DEPENDENTS = { 'common-utils': ['api', 'app', 'cli'] };
// Packages with no TypeScript. Every other package must have all of its checks.
const WITHOUT_TYPESCRIPT = ['otel-collector'];

const CODE = /\.[cm]?[jt]sx?$/;
const TEST = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
const NOT_READ_BY_TESTS = /\.(?:s?css|png|svg|ico|woff2?)$/;
// The source check's own tests take minutes and the other scripts/ci tests take
// seconds, so these run only when something they depend on changed.
const SOURCE_CHECK_INPUTS =
  /^(?:scripts\/ci\/(?:__tests__\/)?source-|\.husky\/|(?:.*\/)?tsconfig[^/]*\.json$|package\.json$|yarn\.lock$|\.nvmrc$)/;

export function parseArgs(argv) {
  const options = { base: 'origin/integration', only: STAGES };
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (!value || value.startsWith('-')) throw new Error(USAGE);
    if (argv[i] === '--base') options.base = value;
    else if (argv[i] === '--only') {
      options.only = value.split(',');
      if (options.only.some(stage => !STAGES.includes(stage)))
        throw new Error(USAGE);
    } else throw new Error(USAGE);
  }
  return options;
}

/** Turn `git diff --name-status -z --no-renames` output into a list. */
export function parseChanges(output) {
  const fields = output.split('\0').filter(Boolean);
  const changes = [];
  for (let i = 0; i < fields.length; i += 2)
    changes.push({ name: fields[i + 1], deleted: fields[i] === 'D' });
  return changes;
}

/**
 * Find the source files that name a changed file by a relative path leading out
 * of their own src/, for example a test that reads a Collector config. Jest only
 * looks inside src/, so it cannot make that connection. `sources` lists
 * { name, text }; the result maps a package to the files that do the naming.
 */
export function findOutsideReaders(names, sources) {
  const readers = new Map();
  for (const { name, text } of sources) {
    const [, pkg] = name.split('/');
    const src = `packages/${pkg}/src/`;
    for (const [, reference] of text.matchAll(
      /['"`]((?:\.\.\/)+[^'"`$\n]*)['"`$]/g,
    )) {
      const target = path.posix.join(path.posix.dirname(name), reference);
      if (`${target}/`.startsWith(src)) continue;
      const folder = target.endsWith('/') ? target : `${target}/`;
      if (
        !names.some(
          changed =>
            changed === target ||
            changed.replace(CODE, '') === target ||
            changed.startsWith(folder),
        )
      )
        continue;
      readers.set(pkg, (readers.get(pkg) ?? new Set()).add(name));
    }
  }
  return readers;
}

/**
 * Decide what to lint and test. `packages` lists workspace directory names and
 * `sources` the files to search with findOutsideReaders. Both results map a
 * package to files; `tests` may say 'all' for a full run.
 */
export function plan(changes, packages, sources = []) {
  const names = changes.map(change => change.name);
  const everything = names.some(name => AFFECTS_EVERY_PACKAGE.test(name));
  const lint = new Map();
  const tests = new Map(everything ? packages.map(name => [name, 'all']) : []);
  const testFile = (pkg, name) => {
    if (tests.get(pkg) !== 'all')
      tests.set(pkg, [...new Set([...(tests.get(pkg) ?? []), name])]);
  };
  for (const { name, deleted } of changes) {
    const [top, pkg, ...rest] = name.split('/');
    if (top !== 'packages' || !packages.includes(pkg)) continue;
    const inPackage = rest.join('/');
    if (!deleted && /\.tsx?$/.test(name))
      lint.set(pkg, [...(lint.get(pkg) ?? []), name]);
    const config = PACKAGE_CONFIG.test(inPackage);
    const source = inPackage.startsWith('src/');
    const test = TEST.test(name) && CODE.test(name);
    if (config || (source && !test && !NOT_READ_BY_TESTS.test(name)))
      for (const dependent of DEPENDENTS[pkg] ?? [])
        tests.set(dependent, 'all');
    if (config) tests.set(pkg, 'all');
    else if (!source || NOT_READ_BY_TESTS.test(name)) continue;
    // Jest cannot look up a file that is gone, or data that a test reads from
    // disk. A deleted test needs nothing, but a deleted test helper does.
    else if (!CODE.test(name) || (deleted && !/\.test\.tsx?$/.test(name)))
      tests.set(pkg, 'all');
    else if (!deleted) testFile(pkg, name);
  }
  const lintConfigs = new Set();
  for (const name of names) {
    const match = LINT_CONFIG.exec(name);
    if (!match) continue;
    for (const pkg of match[1] ? [match[1]] : packages) lintConfigs.add(pkg);
  }
  for (const [pkg, files] of findOutsideReaders(names, sources))
    for (const file of files) testFile(pkg, file);
  return {
    source: changes.filter(change => !change.deleted).map(({ name }) => name),
    lint,
    lintConfigs,
    tests,
    sourceCheck: names.some(name => SOURCE_CHECK_INPUTS.test(name)),
  };
}

/** Name the checks a package has lost, so that it cannot be skipped quietly. */
export function missingChecks({ name, scripts, hasTsconfig }) {
  if (WITHOUT_TYPESCRIPT.includes(name)) return [];
  return [
    ...(hasTsconfig ? [] : ['tsconfig.json']),
    ...['lint', 'ci:unit'].filter(script => !scripts[script]),
  ].map(part => `packages/${name} has no ${part}`);
}

function main(argv) {
  const { base, only } = parseArgs(argv);
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  const git = (...args) => {
    const result = spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    // Stop here: an unreadable diff must not look like "nothing changed".
    if (result.status !== 0)
      throw new Error(
        `git ${args.join(' ')} failed: ${result.stderr || 'no result. Is the history too shallow? Fetch more of it.'}`,
      );
    return result.stdout;
  };
  const mergeBase = git('merge-base', base, 'HEAD').trim();
  // Compare with the working tree, so uncommitted and new files count in a local
  // run. On GitHub the working tree is the commit being checked.
  const changes = [
    ...parseChanges(
      git('diff', '--name-status', '-z', '--no-renames', mergeBase),
    ),
    ...git('ls-files', '--others', '--exclude-standard', '-z')
      .split('\0')
      .filter(Boolean)
      .map(name => ({ name, deleted: false })),
  ];
  if (!changes.length)
    throw new Error(
      `no changed files between ${base} and the working tree, so there is nothing to check. Is the base right?`,
    );
  const packages = [...discoverPackages(root)].map(([name, directory]) => ({
    name,
    directory,
    scripts:
      JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'))
        .scripts ?? {},
    hasTsconfig: existsSync(path.join(directory, 'tsconfig.json')),
  }));
  const missing = packages.flatMap(missingChecks);
  if (missing.length) throw new Error(missing.join('; '));
  const work = plan(
    changes,
    packages.map(({ name }) => name),
    git('ls-files', '-z', 'packages/*/src/*')
      .split('\0')
      .filter(name => CODE.test(name) && existsSync(path.join(root, name)))
      .map(name => ({
        name,
        text: readFileSync(path.join(root, name), 'utf8'),
      })),
  );
  console.log(`pr-check: ${changes.length} changed files since ${mergeBase}`);

  const results = [];
  const run = (stage, label, command, args, cwd = root, output = 'inherit') => {
    console.log(`\n=== ${stage}: ${label}`);
    const started = Date.now();
    const { status, signal, error } = spawnSync(command, args, {
      cwd,
      stdio: ['inherit', output, 'inherit'],
    });
    if (error) console.error(error.message);
    if (signal) console.error(`${command} was stopped by ${signal}`);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    results.push({ stage, label, seconds, ok: status === 0 });
    return status === 0;
  };

  if (only.includes('source') && work.source.length)
    run('source', `${work.source.length} files`, process.execPath, [
      'scripts/ci/source-commit-check.mjs',
      '--',
      ...work.source,
    ]);

  // The other packages read the types and code that common-utils builds.
  const needsBuild =
    only.includes('types') ||
    (only.includes('lint') && work.lint.size) ||
    (only.includes('test') && work.tests.size);
  if (needsBuild)
    run('build', 'common-utils', 'yarn', [
      'nx',
      'run',
      '@hyperdx/common-utils:ci:build',
    ]);

  if (only.includes('types'))
    for (const { name, directory, hasTsconfig } of packages)
      if (hasTsconfig)
        run('types', name, 'yarn', ['tsc', '--noEmit'], directory);

  if (only.includes('lint')) {
    for (const script of ['ratchet.mjs', 'lint-warning-ratchet.mjs'])
      run('lint', script, process.execPath, [`scripts/ci/${script}`]);
    const eslint = ['run', '--top-level', 'eslint'];
    for (const { name, directory, scripts } of packages)
      if (work.lintConfigs.has(name) && scripts.lint)
        run(
          'lint',
          `${name} settings`,
          'yarn',
          [...eslint, '--print-config', 'src/index.ts'],
          directory,
          'ignore',
        );
    for (const { name, directory, scripts } of packages)
      if (work.lint.has(name) && scripts.lint)
        run(
          'lint',
          name,
          'yarn',
          [
            ...eslint,
            '--quiet',
            '--no-warn-ignored',
            ...work.lint.get(name).map(file => path.join(root, file)),
          ],
          directory,
        );
  }

  if (only.includes('test')) {
    const tests = 'scripts/ci/__tests__';
    run('test', 'scripts (node)', process.execPath, [
      '--test',
      '--test-reporter=dot',
      '--test-concurrency=2',
      ...readdirSync(path.join(root, tests))
        .filter(name => name.endsWith('.test.mjs'))
        .filter(name => work.sourceCheck || !name.startsWith('source-'))
        .map(name => `${tests}/${name}`),
    ]);
    run('test', 'scripts (python)', 'python3', [
      '-m',
      'unittest',
      'discover',
      '-s',
      tests,
    ]);
    for (const { name, directory, scripts } of packages) {
      const files = work.tests.get(name);
      if (!files || !scripts['ci:unit']) continue;
      // One Jest process grows by gigabytes over a whole package. Two workers
      // that restart when they pass the limit keep a full run within 4 GB. The
      // CLI is small and must run in one process.
      const workers =
        name === 'cli'
          ? []
          : ['--maxWorkers=2', '--workerIdleMemoryLimit=800MB'];
      // Coverage floors describe the whole package, so they apply only to a
      // full run.
      const args =
        files === 'all'
          ? []
          : [
              '--coverage=false',
              '--passWithNoTests',
              '--findRelatedTests',
              ...files.map(file => path.join(root, file)),
            ];
      run('test', name, 'yarn', ['ci:unit', ...workers, ...args], directory);
    }
  }

  console.log('\n=== summary');
  for (const { stage, label, seconds, ok } of results)
    console.log(
      `${ok ? 'pass' : 'FAIL'}  ${seconds.padStart(6)}s  ${stage}: ${label}`,
    );
  return results.every(({ ok }) => ok) ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`pr-check: ${error.message}`);
    process.exitCode = 1;
  }
}
