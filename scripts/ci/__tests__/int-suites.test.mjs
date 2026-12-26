import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const require = createRequire(import.meta.url);
const { FIXTURE_SUITES, OPT_IN_SUITES } = require('../int-suites.cjs');

const INTEGRATION_TEST = /\.int\.test\.[cm]?[jt]sx?$/;
const COMMANDS = ['ci:int', 'ci:int-fixtures'];

function integrationFiles(packageDir) {
  return readdirSync(path.join(packageDir, 'src'), { recursive: true })
    .map(file => `src/${file.split(path.sep).join('/')}`)
    .filter(file => INTEGRATION_TEST.test(file))
    .sort();
}

/** Ask Jest which files a package script would run. */
function filesRunBy(packageDir, script) {
  const { scripts } = JSON.parse(
    readFileSync(path.join(packageDir, 'package.json'), 'utf8'),
  );
  const [, config] = scripts[script].match(/ --config (\S+)/);
  return execFileSync(
    process.execPath,
    [require.resolve('jest/bin/jest'), '--config', config, '--listTests'],
    { cwd: packageDir, encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean)
    .map(file => path.relative(packageDir, file).split(path.sep).join('/'))
    .sort();
}

/** List every file that is not run by exactly one command. */
function wronglyRun(packageDir) {
  const runs = COMMANDS.map(script => filesRunBy(packageDir, script));
  return integrationFiles(packageDir).flatMap(file => {
    const count = runs.filter(files => files.includes(file)).length;
    return count === 1 ? [] : [`${file}: run by ${count} commands`];
  });
}

const SKIPS_TESTS = /\b(?:describe|it|test)\.skip\b/;

/** Read a test file and the helpers in the same package that it imports. */
function sourceWithHelpers(packageDir, file) {
  const source = readFileSync(path.join(packageDir, file), 'utf8');
  const helpers = [...source.matchAll(/\bfrom '(@\/|\.\.?\/)([^']+)'/g)].map(
    ([, prefix, name]) =>
      prefix === '@/'
        ? path.join(packageDir, 'src', name)
        : path.resolve(packageDir, path.dirname(file), prefix + name),
  );
  return [
    source,
    ...helpers
      .map(helper => `${helper}.ts`)
      .filter(helper => existsSync(helper))
      .map(helper => readFileSync(helper, 'utf8')),
  ].join('\n');
}

/** List files whose source needs settings or skips tests, but are not listed. */
function unlisted(packageDir, name) {
  return integrationFiles(packageDir).flatMap(file => {
    const source = readFileSync(path.join(packageDir, file), 'utf8');
    const problems = [];
    if (
      /\brequire(?:Scratch\w+|ExactReadUrl)\(/.test(source) &&
      !FIXTURE_SUITES[name][file]
    )
      problems.push(`${file}: add it to FIXTURE_SUITES`);
    if (
      SKIPS_TESTS.test(sourceWithHelpers(packageDir, file)) &&
      !OPT_IN_SUITES[name][file]
    )
      problems.push(`${file}: skips tests, so add it to OPT_IN_SUITES`);
    return problems;
  });
}

const packagesWithSuites = readdirSync(path.join(root, 'packages')).filter(
  name => {
    try {
      return integrationFiles(path.join(root, 'packages', name)).length > 0;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  },
);

test('only packages with both commands have integration tests', () => {
  assert.deepEqual(packagesWithSuites, Object.keys(FIXTURE_SUITES));
});

for (const name of Object.keys(FIXTURE_SUITES)) {
  const packageDir = path.join(root, 'packages', name);

  test(`every ${name} integration file is run by exactly one command`, () => {
    assert.deepEqual(wronglyRun(packageDir), []);
    assert.deepEqual(
      filesRunBy(packageDir, 'ci:int-fixtures'),
      Object.keys(FIXTURE_SUITES[name]).sort(),
      'a listed file is missing',
    );
  });

  test(`${name} files that need settings or skip tests are listed`, () => {
    assert.deepEqual(unlisted(packageDir, name), []);
    const files = integrationFiles(packageDir);
    for (const file of Object.keys(OPT_IN_SUITES[name]))
      assert.ok(files.includes(file), `${file} no longer exists`);
  });
}

// A copy of the API package's Jest settings, so new files can be added to it
// without touching the working tree.
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'int-suites-')));
after(() => rmSync(scratch, { recursive: true, force: true }));

test('a new integration file is run by one command, or the check fails', () => {
  const api = path.join(root, 'packages/api');
  const copy = path.join(scratch, 'packages/api');
  mkdirSync(path.join(copy, 'src/__tests__'), { recursive: true });
  for (const entry of readdirSync(api))
    if (/^(?:jest\..*|package\.json|tsconfig.*\.json)$/.test(entry))
      cpSync(path.join(api, entry), path.join(copy, entry));
  for (const folder of ['src/testSupport', 'src/lake/testSupport'])
    cpSync(path.join(api, folder), path.join(copy, folder), {
      recursive: true,
    });
  symlinkSync(path.join(root, 'scripts'), path.join(scratch, 'scripts'));
  symlinkSync(
    path.join(root, 'node_modules'),
    path.join(scratch, 'node_modules'),
  );
  const add = (file, source = '') => {
    mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
    writeFileSync(path.join(copy, file), source);
  };

  // An ordinary new file runs with ci-int, without listing it anywhere.
  const ordinary = 'src/newArea/__tests__/newSuite.int.test.ts';
  add(ordinary, "it('works', () => {});");
  assert.deepEqual(filesRunBy(copy, 'ci:int'), [ordinary]);
  assert.deepEqual(filesRunBy(copy, 'ci:int-fixtures'), []);
  assert.deepEqual(wronglyRun(copy), []);
  assert.deepEqual(unlisted(copy, 'api'), []);

  // A file where Jest does not look would be left out, so the check fails.
  const misplaced = 'src/newArea/misplaced.int.test.ts';
  add(misplaced);
  assert.deepEqual(wronglyRun(copy), [`${misplaced}: run by 0 commands`]);
  rmSync(path.join(copy, misplaced));

  // So does a new guarded or skipping suite that nobody listed.
  const guarded = 'src/newArea/__tests__/guarded.int.test.ts';
  add(guarded, "requireScratchMongoUri('A', 'b');");
  const skipping = 'src/newArea/__tests__/skipping.int.test.ts';
  add(skipping, 'const live = process.env.A ? describe : describe.skip;');
  add('src/newArea/helper.ts', 'export const live = it.skip;');
  const indirect = 'src/newArea/__tests__/indirect.int.test.ts';
  add(indirect, "import { live } from '@/newArea/helper';");
  assert.deepEqual(unlisted(copy, 'api'), [
    `${guarded}: add it to FIXTURE_SUITES`,
    `${indirect}: skips tests, so add it to OPT_IN_SUITES`,
    `${skipping}: skips tests, so add it to OPT_IN_SUITES`,
  ]);
});
