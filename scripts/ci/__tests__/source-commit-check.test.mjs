import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
  new URL('../source-commit-check.mjs', import.meta.url),
);
const hook = fileURLToPath(
  new URL('../../../.husky/pre-commit', import.meta.url),
);

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'source-commit-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const write = (name, text) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  };
  git('init', '--quiet');
  write('tsconfig.json', '{"compilerOptions":{"strict":true,"types":[]}}\n');
  git('add', 'tsconfig.json');
  // No commits, including in fixtures; an unborn index exercises the hook too.
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
    });
    return {
      ...result,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    };
  };
  return { root, git, write, run };
}

function passed(result) {
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /source-commit-check: OK/);
}

function failed(result, pattern) {
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, pattern);
}

test('generic arrow functions are formatted by file type', t => {
  const { write, run } = fixture(t);
  write('plain.ts', 'export const same = <T>(value: T): T => value;\n');
  assert.equal(run('--', 'plain.ts').status, 0);
  write('comma.ts', 'export const same = <T,>(value: T): T => value;\n');
  assert.match(run('--', 'comma.ts').output, /format: comma\.ts/);
});

test('explicit positive TS and JS source checks do not need a project scan', t => {
  const f = fixture(t);
  f.write('src/good.ts', 'export const answer: number = 42;\n');
  f.write('src/good.mjs', 'export const answer = 42;\n');
  f.write('src/unselected.ts', 'this is not even valid TypeScript');
  passed(f.run('--', 'src/good.ts', 'src/good.mjs'));
});

test('format, static lint and semantic type failures are separate gates', t => {
  const f = fixture(t);
  f.write('src/format.ts', 'export const answer:number=42;\n');
  failed(f.run('--', 'src/format.ts'), /format: src\/format\.ts/);
  f.write('src/lint.ts', 'debugger;\nexport const answer = 42;\n');
  failed(f.run('--', 'src/lint.ts'), /lint:.*no-debugger/);
  f.write('src/type.ts', "export const answer: number = 'wrong';\n");
  failed(f.run('--', 'src/type.ts'), /type:.*TS2322/);
  f.write(
    'src/type.mjs',
    '/** @type {number} */\nexport const answer = "wrong";\n',
  );
  failed(f.run('--', 'src/type.mjs'), /type:.*TS2322/);
  f.write(
    'src/checked.mjs',
    '// @ts-check\nexport const value = 42;\nvalue();\n',
  );
  failed(f.run('--', 'src/checked.mjs'), /type:.*TS2349/);
});

test('legacy JS has syntax/correctness lint without a new formatting gate', t => {
  const f = fixture(t);
  f.write('src/legacy.mjs', 'export  const answer=42;\n');
  passed(f.run('--', 'src/legacy.mjs'));
  f.write(
    'src/legacy.mjs',
    "export const marker = '/** @type {number} */';\nexport const value = {};\nvalue.answer = 42;\n",
  );
  passed(f.run('--', 'src/legacy.mjs'));
  f.write('src/legacy.mjs', 'export const answer = unknownFixtureName;\n');
  failed(f.run('--', 'src/legacy.mjs'), /lint:.*no-undef/);
  f.write('src/legacy.mjs', 'export const answer: number = 42;\n');
  failed(f.run('--', 'src/legacy.mjs'), /syntax:/);
});

test('plain JSX rejects TypeScript syntax independently of the TS lint parser', t => {
  const f = fixture(t);
  f.write('src/value.jsx', 'export const value: number = 42;\n');
  failed(f.run('--', 'src/value.jsx'), /syntax:/);
  f.write('src/value.jsx', 'export const view = <div>Hello</div>;\n');
  passed(f.run('--', 'src/value.jsx'));
});

test('JS package type uses staged JSON and permits CommonJS top-level return', t => {
  const f = fixture(t);
  f.write('package.json', '{"type":"commonjs"}\n');
  f.write('src/value.js', 'if (module.parent) return;\nmodule.exports = 42;\n');
  f.git('add', 'package.json', 'src/value.js');
  f.write('package.json', '{"type":"module"}\n');
  passed(f.run('--staged', '--', 'src/value.js'));
  failed(f.run('--', 'src/value.js'), /syntax:/);
});

test('tsconfig noCheck cannot disable selected semantic validation', t => {
  const f = fixture(t);
  f.write('tsconfig.json', '{"compilerOptions":{"types":[],"noCheck":true}}\n');
  f.write('src/value.ts', "export const value: number = 'wrong';\n");
  failed(f.run('--', 'src/value.ts'), /type:.*TS2322/);
});

test('selected declaration files receive semantic diagnostics', t => {
  const f = fixture(t);
  f.write(
    'src/value.d.ts',
    'export declare const value: MissingFixtureType;\n',
  );
  failed(f.run('--', 'src/value.d.ts'), /type:.*TS2304/);
});

test('compiler resolves local imports statically and checks selected consumers', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const answer: string = "wrong";\n');
  f.write(
    'src/use.ts',
    "import { answer } from './value';\n\nexport const value: number = answer;\n",
  );
  failed(f.run('--', 'src/use.ts'), /type:.*TS2322/);
});

test('all selected names are denied before any selected content read', t => {
  const f = fixture(t);
  // Missing earlier source makes the order observable without touching secrets.
  failed(
    f.run('--', 'src/missing.ts', '.env.development'),
    /credential-like path refused.*\.env\.development/,
  );
  for (const name of [
    'credentials.json',
    'credentials.local.json',
    'secrets.production.yaml',
    '.env-production.json',
    'secrets.json',
    'private.json',
    'private/key.pem',
    '.aws/config',
  ]) {
    failed(f.run('--', name), /credential-like path refused/);
  }
});

test('staged dummy credential refusal happens before any index blob read', t => {
  const f = fixture(t);
  f.write('src/good.ts', 'export const answer = 42;\n');
  f.write('.env.dummy', 'DISPOSABLE_DUMMY_SENTINEL_NEVER_READ\n');
  f.git('add', 'src/good.ts', '.env.dummy');
  f.write(
    'observe.mjs',
    `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawnSync;
cp.spawnSync = (program, args, options) => {
  if (program === 'git' && args.includes('diff') && !['--no-renames', '--no-ext-diff', '--no-textconv', '--no-replace-objects'].every(flag => args.includes(flag))) throw new Error('MISSING_METADATA_GUARDS');
  if (program === 'git' && (args.includes('show') || args.includes('cat-file'))) throw new Error('BLOB_READ_BEFORE_DENIAL');
  return spawn(program, args, options);
};
const read = fs.readFileSync;
fs.readFileSync = (filename, ...args) => {
  if (String(filename).endsWith('.env.dummy')) throw new Error('DUMMY_CONTENT_READ');
  return read(filename, ...args);
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    ['--import', path.join(f.root, 'observe.mjs'), script],
    { cwd: f.root, encoding: 'utf8', timeout: 60000 },
  );
  failed(
    { ...result, output: `${result.stdout}${result.stderr}` },
    /credential-like path refused/,
  );
  assert.doesNotMatch(
    `${result.stdout}${result.stderr}`,
    /BLOB_READ|DUMMY_CONTENT/,
  );
});

test('compiler refuses credential-like imports before obtaining their bytes', t => {
  const f = fixture(t);
  f.write(
    'src/use.ts',
    "import value from '../credentials.json';\n\nexport { value };\n",
  );
  // This is a disposable dummy sentinel, not a credential file.
  f.write('credentials.json', 'DUMMY_SENTINEL_NOT_JSON_NEVER_READ');
  failed(f.run('--', 'src/use.ts'), /credential-like path refused/);
});

test('staged source passes despite invalid unstaged bytes and vice versa', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const value: number = 42;\n');
  f.git('add', 'src/value.ts');
  const indexBefore = readFileSync(path.join(f.root, '.git/index'));
  f.write('src/value.ts', "export const value: number = 'wrong';\n");
  passed(f.run());
  assert.deepEqual(readFileSync(path.join(f.root, '.git/index')), indexBefore);
  assert.equal(f.git('stash', 'list'), '');
  failed(f.run('--', 'src/value.ts'), /type:.*TS2322/);
  f.git('add', 'src/value.ts');
  f.write('src/value.ts', 'export const value: number = 42;\n');
  failed(f.run(), /type:.*TS2322/);
});

test('staged OIDs are pinned and an index change during validation is rejected', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const value: number = 42;\n');
  f.git('add', 'src/value.ts');
  f.write(
    'race.mjs',
    `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawnSync;
let changed = false;
cp.spawnSync = (program, args, options) => {
  const result = spawn(program, args, options);
  if (!changed && program === 'git' && args.includes('ls-files')) {
    changed = true;
    fs.writeFileSync('src/value.ts', "export const value: number = 'wrong';\\n");
    const update = spawn('git', ['add', '--', 'src/value.ts'], { encoding: 'utf8' });
    if (update.status !== 0) throw new Error(update.stderr);
  }
  return result;
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    ['--import', path.join(f.root, 'race.mjs'), script],
    { cwd: f.root, encoding: 'utf8', timeout: 60000 },
  );
  const output = `${result.stdout}${result.stderr}`;
  failed({ ...result, output }, /index changed during validation/);
  assert.doesNotMatch(output, /TS2322/);
});

test('normal staged discovery rejects a newly staged path before reporting success', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const value = 42;\n');
  f.git('add', 'src/value.ts');
  f.write(
    'race.mjs',
    `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawnSync;
let changed = false;
cp.spawnSync = (program, args, options) => {
  const result = spawn(program, args, options);
  if (!changed && program === 'git' && args.includes('ls-files')) {
    changed = true;
    fs.writeFileSync('.env.dummy', 'DISPOSABLE_DUMMY_SENTINEL_NEVER_READ\\n');
    const update = spawn('git', ['add', '--', '.env.dummy'], { encoding: 'utf8' });
    if (update.status !== 0) throw new Error(update.stderr);
  }
  return result;
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    ['--import', path.join(f.root, 'race.mjs'), script],
    { cwd: f.root, encoding: 'utf8', timeout: 60000 },
  );
  failed(
    { ...result, output: `${result.stdout}${result.stderr}` },
    /(?:index|staged selection) changed during validation/,
  );
});

test('source closure uses one complete index metadata snapshot, not per-path captures', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const value = 42;\n');
  f.git('add', 'src/value.ts');
  f.write(
    'observe.mjs',
    `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawnSync;
const calls = [];
cp.spawnSync = (program, args, options) => {
  if (program === 'git' && args.includes('ls-files')) calls.push(args);
  return spawn(program, args, options);
};
process.on('exit', () => fs.writeFileSync('metadata-calls.json', JSON.stringify(calls)));
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    ['--import', path.join(f.root, 'observe.mjs'), script],
    { cwd: f.root, encoding: 'utf8', timeout: 60000 },
  );
  passed({ ...result, output: `${result.stdout}${result.stderr}` });
  const calls = JSON.parse(
    readFileSync(path.join(f.root, 'metadata-calls.json'), 'utf8'),
  );
  assert.equal(
    calls.length,
    2,
    'one capture and one final complete metadata check',
  );
  assert.ok(
    calls.every(args => args.includes('--stage') && !args.includes('--')),
  );
});

test('Git replacement refs cannot substitute the pinned source blob', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const value: number = 42;\n');
  f.git('add', 'src/value.ts');
  const oid = f.git('rev-parse', ':src/value.ts').trim();
  const substitute = spawnSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: f.root,
    encoding: 'utf8',
    input: "export const value: number = 'wrong';\n",
  });
  assert.equal(substitute.status, 0, substitute.stderr);
  f.git('replace', oid, substitute.stdout.trim());
  passed(f.run('--staged', '--', 'src/value.ts'));
});

test('a frozen tool resolves installed compiler libraries through per-package aliases', t => {
  const f = fixture(t);
  const isolated = 'isolated-tool/scripts/ci/source-commit-check.mjs';
  f.write(isolated, readFileSync(script, 'utf8'));
  f.write(
    'isolated-tool/scripts/ci/source-openapi-check.mjs',
    readFileSync(
      path.join(path.dirname(script), 'source-openapi-check.mjs'),
      'utf8',
    ),
  );
  const modules = path.resolve(path.dirname(script), '../../node_modules');
  for (const name of [
    'typescript',
    'prettier',
    'eslint',
    '@typescript-eslint/parser',
    '@typescript-eslint/eslint-plugin',
    'globals',
    'eslint-plugin-react-hooks',
    '@babel/parser',
    'yaml',
  ]) {
    const alias = path.join(f.root, 'isolated-tool/node_modules', name);
    mkdirSync(path.dirname(alias), { recursive: true });
    symlinkSync(path.join(modules, name), alias);
  }
  f.write('src/value.ts', 'export const value: number = 42;\n');
  f.git('add', 'src/value.ts');
  const result = spawnSync(
    process.execPath,
    [path.join(f.root, isolated), '--staged', '--', 'src/value.ts'],
    { cwd: f.root, encoding: 'utf8', timeout: 60000 },
  );
  passed({ ...result, output: `${result.stdout}${result.stderr}` });
});

test('app staged tooling resolves Node types without generated Next declarations', t => {
  const f = fixture(t);
  f.write(
    'packages/app/tsconfig.json',
    '{"compilerOptions":{"strict":true,"types":[]},"include":["next-env.d.ts"]}\n',
  );
  f.write(
    'packages/app/tool.ts',
    `import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const cwd: string = process.cwd();
export const bytes: Buffer = Buffer.from('owned');
export const read = readFile;
export const file = join(cwd, 'owned');
`,
  );
  f.git('add', 'packages/app/tsconfig.json', 'packages/app/tool.ts');
  f.write('packages/app/next-env.d.ts', 'UNINDEXED_GENERATED_SENTINEL');
  passed(f.run());
  passed(f.run('--staged', '--', 'packages/app/tool.ts'));
});

for (const workspace of ['app', 'api']) {
  test(`${workspace} workspace dist imports resolve pinned source, never generated declarations`, t => {
    const f = fixture(t);
    f.write(
      `packages/${workspace}/tsconfig.json`,
      '{"compilerOptions":{"strict":true,"types":[]}}\n',
    );
    f.write(
      'packages/common-utils/package.json',
      '{"name":"@hyperdx/common-utils","main":"dist/types.js"}\n',
    );
    f.write(
      'packages/common-utils/src/types.ts',
      'export const answer = 42;\n',
    );
    f.write(
      'packages/common-utils/src/detectionCorrelation.ts',
      'export type Pair = { value: number };\n',
    );
    f.write(
      `packages/${workspace}/use.ts`,
      `import type { Pair } from '@hyperdx/common-utils/dist/detectionCorrelation';
import { answer } from '@hyperdx/common-utils/dist/types';

export const value: Pair = { value: answer };
`,
    );
    f.git('add', 'packages');
    mkdirSync(path.join(f.root, 'node_modules/@hyperdx'), { recursive: true });
    symlinkSync(
      path.join(f.root, 'packages/common-utils'),
      path.join(f.root, 'node_modules/@hyperdx/common-utils'),
    );
    f.write(
      'packages/common-utils/src/types.ts',
      "export const answer = 'incompatible unstaged source';\n",
    );
    f.write(
      'packages/common-utils/dist/types.d.ts',
      'export declare const answer: number;\n',
    );
    f.write(
      `packages/${workspace}/next-env.d.ts`,
      'UNINDEXED_GENERATED_SENTINEL',
    );
    f.write(
      'observe.mjs',
      `import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const root = process.cwd();
const forbidden = filename => typeof filename === 'string' && (
  filename === path.join(root, 'packages/${workspace}/next-env.d.ts') ||
  filename.startsWith(path.join(root, 'packages/common-utils/dist/')) ||
  filename.startsWith(path.join(root, 'packages/common-utils/src/'))
);
for (const name of ['readFileSync', 'openSync']) {
  const original = fs[name];
  fs[name] = (filename, ...args) => {
    if (forbidden(filename)) throw new Error('GENERATED_OR_WORKTREE_CONTENT_READ');
    return original(filename, ...args);
  };
}
syncBuiltinESMExports();
`,
    );
    const observed = (...args) => {
      const result = spawnSync(
        process.execPath,
        ['--import', path.join(f.root, 'observe.mjs'), script, ...args],
        { cwd: f.root, encoding: 'utf8', timeout: 60000 },
      );
      return { ...result, output: `${result.stdout}${result.stderr}` };
    };
    const before = readFileSync(path.join(f.root, '.git/index'));
    passed(observed());
    passed(observed('--staged', '--', `packages/${workspace}/use.ts`));
    assert.deepEqual(readFileSync(path.join(f.root, '.git/index')), before);
    failed(f.run('--', `packages/${workspace}/use.ts`), /type:.*TS2322/);
    f.git('add', 'packages/common-utils/src/types.ts');
    f.write(
      'packages/common-utils/src/types.ts',
      'export const answer = 42;\n',
    );
    const incompatible = observed(
      '--staged',
      '--',
      `packages/${workspace}/use.ts`,
    );
    failed(incompatible, /type:.*TS2322/);
    assert.doesNotMatch(
      incompatible.output,
      /GENERATED_OR_WORKTREE_CONTENT_READ/,
    );
  });
}

test('staged dependency and JSON tsconfig bytes, not worktree bytes, are used', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const answer: number = 42;\n');
  f.write(
    'src/use.ts',
    "import { answer } from './value';\n\nexport const value: number = answer;\n",
  );
  f.git('add', 'src/value.ts', 'src/use.ts');
  f.write('src/value.ts', "export const answer: string = 'wrong';\n");
  f.write('tsconfig.json', 'INVALID_UNSTAGED_JSON');
  passed(f.run('--staged', '--', 'src/use.ts'));
});

test('staged imports resolve even when their indexed directory is deleted in the worktree', t => {
  const f = fixture(t);
  f.write('src/nested/value.ts', 'export const value = 42;\n');
  f.write(
    'src/use.ts',
    "import { value } from './nested/value';\n\nexport { value };\n",
  );
  f.git('add', 'src');
  rmSync(path.join(f.root, 'src/nested'), { recursive: true });
  passed(f.run('--staged', '--', 'src/use.ts'));
});

test('staged source cannot depend on an unstaged new module', t => {
  const f = fixture(t);
  f.write('src/new.ts', 'export const value = 42;\n');
  f.write(
    'src/use.ts',
    "import { value } from './new';\n\nexport { value };\n",
  );
  f.git('add', 'src/use.ts');
  failed(f.run('--staged', '--', 'src/use.ts'), /type:.*TS2307/);
  f.git('add', 'src/new.ts');
  passed(f.run('--staged', '--', 'src/use.ts'));
});

for (const race of ['leaf', 'ancestor']) {
  test(`explicit ${race} symlink replacement is refused before descriptor bytes`, t => {
    const f = fixture(t);
    f.write('src/value.ts', 'export const value = 42;\n');
    f.write('credentials/value.ts', 'DISPOSABLE_DUMMY_SENTINEL_NEVER_READ\n');
    f.write(
      'race.mjs',
      `import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync;
const read = fs.readFileSync;
let changed = false;
const target = path.join(process.cwd(), 'src/value.ts');
function replace(filename) {
  if (changed || filename !== target) return;
  changed = true;
  if (${JSON.stringify(race)} === 'leaf') {
    fs.unlinkSync(target);
    fs.symlinkSync('../credentials/value.ts', target);
  } else {
    fs.renameSync('src', 'original-src');
    fs.symlinkSync('credentials', 'src');
  }
}
fs.openSync = (filename, ...args) => { replace(filename); return open(filename, ...args); };
fs.readFileSync = (filename, ...args) => {
  if (typeof filename === 'string') replace(filename);
  const actual = typeof filename === 'number' ? fs.realpathSync('/proc/self/fd/' + filename) : typeof filename === 'string' && filename === target ? fs.realpathSync(filename) : '';
  if (actual.includes('/credentials/')) throw new Error('DUMMY_CONTENT_READ_ATTEMPT');
  return read(filename, ...args);
};
syncBuiltinESMExports();
`,
    );
    const result = spawnSync(
      process.execPath,
      ['--import', path.join(f.root, 'race.mjs'), script, '--', 'src/value.ts'],
      { cwd: f.root, encoding: 'utf8', timeout: 60000 },
    );
    const output = `${result.stdout}${result.stderr}`;
    failed({ ...result, output }, /unsafe|ELOOP|credential-like path refused/);
    assert.doesNotMatch(output, /DUMMY_CONTENT_READ_ATTEMPT/);
  });
}

test('dependency credential names are denied before installed symlink resolution', t => {
  const f = fixture(t);
  f.write(
    'tsconfig.json',
    '{"compilerOptions":{"types":[],"resolveJsonModule":true}}\n',
  );
  f.write('safe.json', '{"value":42}\n');
  mkdirSync(path.join(f.root, 'node_modules'));
  symlinkSync(
    '../safe.json',
    path.join(f.root, 'node_modules/credentials.json'),
  );
  f.write(
    'src/use.ts',
    "import config from '../node_modules/credentials.json';\n\nexport const value = config.value;\n",
  );
  failed(f.run('--', 'src/use.ts'), /credential-like path refused/);
});

test('index symlinks and worktree symlink components are refused', t => {
  const f = fixture(t);
  f.write('src/good.ts', 'export const answer = 42;\n');
  symlinkSync('good.ts', path.join(f.root, 'src/link.ts'));
  failed(f.run('--', 'src/link.ts'), /symlink/);
  f.git('add', 'src/link.ts');
  failed(f.run('--staged', '--', 'src/link.ts'), /symlink/);
  symlinkSync('src', path.join(f.root, 'linked'));
  failed(f.run('--', 'linked/good.ts'), /symlink/);
});

test('unsupported paths and selections fail explicitly, without a content read', t => {
  const f = fixture(t);
  failed(f.run('--', 'unknown.bin'), /unsupported selection/);
  failed(f.run('--', '../escape.ts'), /outside|unsafe/);
  failed(f.run('--', '/absolute.ts'), /relative|unsafe/);
  failed(f.run('--', 'src'), /unsupported selection/);
});

test('external API selections require the static contract graph', t => {
  const f = fixture(t);
  const name = 'packages/api/src/routers/external-api/example.ts';
  f.write('packages/api/.spectral.yaml', 'extends: [spectral:oas]\n');
  f.write(name, 'export const value = 42;\n');
  failed(f.run('--', name), /OpenAPI source check: missing worktree source/);
});

test('integrated OpenAPI gate validates index contract and detects artifact drift', t => {
  const f = fixture(t);
  const route = 'packages/api/src/routers/external-api/v2/example.ts';
  const artifact = 'packages/api/openapi.json';
  const definition = {
    openapi: '3.0.0',
    info: { title: 'Dummy API', version: '1.0.0' },
    servers: [{ url: '/' }],
    tags: [{ name: 'Example' }],
  };
  f.write(
    route,
    `/**
 * @openapi
 * /example:
 *   get:
 *     operationId: example
 *     description: Disposable fixture example.
 *     tags: [Example]
 *     responses:
 *       '200':
 *         description: Dummy success.
 */
export {};
`,
  );
  f.write(
    'packages/api/src/utils/swagger.ts',
    `export const swaggerOptions = ${JSON.stringify({ definition, apis: ['./src/routers/external-api/v2/example.ts'] })};\n`,
  );
  f.write(
    'packages/api/scripts/generate-api-docs.ts',
    `import fs from 'fs';
import path from 'path';
import swaggerJsdoc from 'swagger-jsdoc';
import { swaggerOptions } from '../src/utils/swagger';
const specs = swaggerJsdoc(swaggerOptions);
const outputPath = path.resolve(__dirname, '../openapi.json');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(specs, null, 2));
`,
  );
  f.write('packages/api/.spectral.yaml', 'extends: [spectral:oas]\n');
  const require = createRequire(import.meta.url);
  const document = require('swagger-jsdoc')({
    definition,
    apis: [path.join(f.root, route)],
  });
  f.write(artifact, JSON.stringify(document));
  f.git('add', 'packages/api');
  f.write(
    'packages/api/.spectral.yaml',
    'extends: ./DUMMY_RUNTIME_CONFIG.mjs\n',
  );
  passed(f.run('--staged', '--', artifact));
  document.info.title = 'Drifted fixture';
  f.write(artifact, JSON.stringify(document));
  f.git('add', artifact);
  failed(
    f.run('--staged', '--', artifact),
    /OpenAPI source check:.*artifact drifts/,
  );
});

test('no runtime ESLint, formatter, tsconfig plugin or application imports', t => {
  const f = fixture(t);
  const trap = "throw new Error('CONFIG_OR_APPLICATION_EXECUTED');\n";
  f.write('eslint.config.mjs', trap);
  f.write('.prettierrc.cjs', trap);
  f.write(
    'tsconfig.json',
    '{"compilerOptions":{"types":[],"plugins":[{"name":"./trap.cjs"}]}}\n',
  );
  f.write('trap.cjs', trap);
  f.write(
    'src/trap.ts',
    "throw new Error('APPLICATION_EXECUTED');\n\nexport const value = 42;\n",
  );
  f.write(
    'src/use.ts',
    "import { value } from './trap';\n\nexport { value };\n",
  );
  passed(f.run('--', 'src/use.ts'));
  assert.doesNotMatch(f.run('--', 'src/use.ts').output, /EXECUTED/);
});

test('UTF-8 decoding rejects invalid bytes without rejecting a literal replacement character', t => {
  const f = fixture(t);
  f.write(
    'docs/valid.md',
    `Literal ${String.fromCharCode(0xfffd)} character.\n`,
  );
  passed(f.run('--', 'docs/valid.md'));
  f.write('docs/invalid.md', Buffer.from([0xff]));
  failed(f.run('--', 'docs/invalid.md'), /invalid UTF-8 source/);
  f.git('add', 'docs/invalid.md');
  failed(f.run('--staged', '--', 'docs/invalid.md'), /invalid UTF-8 source/);
});

test('Go, Python, shell, JSON, YAML and Markdown checks are check-only', t => {
  const f = fixture(t);
  const files = {
    'src/main.go': 'package main\n\nfunc main() {}\n',
    'patch/main.go.txt': 'package main\nfunc main() { }\n',
    Dockerfile: 'FROM scratch\nCOPY app /app\n',
    'snapshots/example.snap': 'exports[`dummy snapshot`] = `dummy fixture`;\n',
    'src/main.py': 'answer = 42\n',
    'scripts/check.sh': '#!/bin/sh\nprintf "%s\\n" hello\n',
    'data.json': '{ "answer": 42 }\n',
    'config.yaml': 'answer: 42\n',
    'docs/note.md': '# Note\n\nA simple source check.\n',
  };
  for (const [name, text] of Object.entries(files)) f.write(name, text);
  passed(f.run('--', ...Object.keys(files)));
  for (const [name, text] of Object.entries(files)) {
    assert.equal(readFileSync(path.join(f.root, name), 'utf8'), text);
  }
  f.write('src/main.py', 'def invalid(\n');
  failed(f.run('--', 'src/main.py'), /syntax: src\/main\.py/);
  f.write('src/main.go', 'package main\nfunc broken(\n');
  failed(f.run('--', 'src/main.go'), /syntax: src\/main\.go/);
  f.write('config.yaml', 'answer: 42\nanswer: 43\n');
  failed(f.run('--', 'config.yaml'), /syntax: config\.yaml/);
});

test('named Dockerfiles and Bats suites receive the text checks', t => {
  const f = fixture(t);
  const files = {
    'docker/Dockerfile.clicksec': 'FROM scratch\n',
    'fixtures/api.Dockerfile': 'FROM scratch\n',
    'smoke/runtime.bats': '#!/usr/bin/env bats\n@test "x" {\n  true\n}\n',
  };
  for (const [name, text] of Object.entries(files)) f.write(name, text);
  passed(f.run('--', ...Object.keys(files)));
  f.write('smoke/broken.bats', Buffer.from([0xff]));
  failed(f.run('--', 'smoke/broken.bats'), /invalid UTF-8 source/);
  failed(f.run('--', 'fixtures/api.Dockerfile.bak'), /unsupported selection/);
});

test('ordinary text artifacts and binary asset metadata are supported', t => {
  const f = fixture(t);
  f.write('yarn.lock', '# Lockfile fixture\n');
  f.write('.config/wt.toml', '[worktree]\n');
  f.write('assets/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  f.write('assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]));
  f.git(
    'add',
    'yarn.lock',
    '.config/wt.toml',
    'assets/icon.svg',
    'assets/logo.png',
  );
  passed(f.run());
  failed(f.run('--', 'assets/missing.png'), /missing source/);
  assert.match(
    f.run().output,
    /metadata-only assets \(content not validated\): assets\/logo\.png/,
  );
  failed(
    f.run('--', '.config/credentials.toml'),
    /credential-like path refused/,
  );
  f.write(
    'observe.mjs',
    `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawnSync;
cp.spawnSync = (program, args, options) => {
  if (program === 'git' && args.includes('cat-file')) throw new Error('ASSET_CONTENT_READ');
  return spawn(program, args, options);
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      path.join(f.root, 'observe.mjs'),
      script,
      '--staged',
      '--',
      'assets/logo.png',
    ],
    { cwd: f.root, encoding: 'utf8', timeout: 60000 },
  );
  passed({ ...result, output: `${result.stdout}${result.stderr}` });
});

test('app ambient roots use staged declarations without a source scan', t => {
  const f = fixture(t);
  f.write(
    'packages/app/tsconfig.json',
    '{"compilerOptions":{"strict":true,"types":[]},"include":["**/*.ts"]}\n',
  );
  f.write(
    'packages/app/next-env.d.ts',
    "declare module '*.module.scss' { const styles: Record<string, string>; export default styles; }\n",
  );
  f.write(
    'packages/app/src/panel.ts',
    "import styles from './panel.module.scss';\n\nexport const label: string = styles.header;\n",
  );
  f.git('add', 'packages/app');
  f.write(
    'packages/app/next-env.d.ts',
    "declare module '*.module.scss' { const styles: Record<string, number>; export default styles; }\n",
  );
  passed(f.run('--staged', '--', 'packages/app/src/panel.ts'));
  failed(f.run('--', 'packages/app/src/panel.ts'), /type:.*TS2322/);
});

test('explicit config declaration roots supply ambient types', t => {
  const f = fixture(t);
  f.write(
    'tsconfig.json',
    '{"compilerOptions":{"strict":true,"types":[]},"files":["ambient.d.ts"]}\n',
  );
  f.write('ambient.d.ts', 'declare const ambientAnswer: number;\n');
  f.write('src/value.ts', 'export const value: number = ambientAnswer;\n');
  passed(f.run('--', 'src/value.ts'));
});

test('checked JS policy is independent of TS files selected alongside it', t => {
  const f = fixture(t);
  f.write(
    'src/value.mjs',
    '// @ts-check\nexport function value(input) { return input; }\n',
  );
  f.write('src/good.ts', 'export const value = 42;\n');
  passed(f.run('--', 'src/value.mjs'));
  passed(f.run('--', 'src/value.mjs', 'src/good.ts'));
  f.write('src/good.ts', "export const value: number = 'wrong';\n");
  failed(f.run('--', 'src/value.mjs', 'src/good.ts'), /type:.*TS2322/);
});

test('React hook order and dependency correctness remain enforced', t => {
  const f = fixture(t);
  f.write(
    'src/hooks.jsx',
    'export function Panel({ enabled }) {\n  if (enabled) { React.useState(0); }\n  return null;\n}\n',
  );
  failed(f.run('--', 'src/hooks.jsx'), /lint:.*react-hooks\/rules-of-hooks/);
  f.write(
    'src/hooks.jsx',
    'export function Panel({ value }) {\n  React.useEffect(() => { console.log(value); }, []);\n  return null;\n}\n',
  );
  failed(f.run('--', 'src/hooks.jsx'), /lint:.*react-hooks\/exhaustive-deps/);
});

test('Python compile catches contextual syntax without executing source', t => {
  const f = fixture(t);
  for (const text of [
    'return 1\n',
    'break\n',
    'continue\n',
    'await value\n',
    'nonlocal value\n',
  ]) {
    f.write('src/value.py', text);
    failed(f.run('--', 'src/value.py'), /syntax: src\/value\.py/);
  }
  f.write('src/value.py', 'raise RuntimeError("SOURCE_MUST_NOT_EXECUTE")\n');
  passed(f.run('--', 'src/value.py'));
});

test('FIFO replacement is opened nonblocking and refused before reading', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const value = 42;\n');
  f.write(
    'race.mjs',
    `import fs from 'node:fs';
import cp from 'node:child_process';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync;
const target = path.join(process.cwd(), 'src/value.ts');
fs.openSync = (filename, flags, ...args) => {
  if (filename === target) {
    if (!(flags & fs.constants.O_NONBLOCK)) throw new Error('FIFO_OPEN_WOULD_BLOCK');
    fs.unlinkSync(target);
    cp.execFileSync('mkfifo', [target]);
  }
  return open(filename, flags, ...args);
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    ['--import', path.join(f.root, 'race.mjs'), script, '--', 'src/value.ts'],
    { cwd: f.root, encoding: 'utf8', timeout: 5000 },
  );
  failed(
    { ...result, output: `${result.stdout}${result.stderr}` },
    /unsafe source changed before content read/,
  );
});

test('copied checker resolves its canonical trusted dependency root', t => {
  const f = fixture(t);
  const sourceRoot = path.resolve(path.dirname(script), '../..');
  f.write('scripts/ci/source-commit-check.mjs', readFileSync(script));
  f.write(
    'scripts/ci/source-openapi-check.mjs',
    readFileSync(path.join(path.dirname(script), 'source-openapi-check.mjs')),
  );
  symlinkSync(
    path.join(sourceRoot, 'node_modules'),
    path.join(f.root, 'node_modules'),
  );
  f.write(
    'tsconfig.json',
    '{"compilerOptions":{"strict":true,"types":["@types/node"]}}\n',
  );
  f.write('src/value.ts', 'export const value: number = 42;\n');
  f.git('add', 'tsconfig.json', 'src/value.ts');
  const result = spawnSync(
    process.execPath,
    [
      path.join(f.root, 'scripts/ci/source-commit-check.mjs'),
      '--staged',
      '--',
      'src/value.ts',
    ],
    { cwd: f.root, encoding: 'utf8', timeout: 60000 },
  );
  passed({ ...result, output: `${result.stdout}${result.stderr}` });
});

test('Git validation cannot enable lazy promisor object fetching', t => {
  const f = fixture(t);
  f.write('src/value.ts', 'export const value = 42;\n');
  f.git('add', 'src/value.ts');
  f.write(
    'observe.mjs',
    `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = cp.spawnSync;
cp.spawnSync = (program, args, options) => {
  if (program === 'git' && options.env?.GIT_NO_LAZY_FETCH !== '1') throw new Error('LAZY_FETCH_NOT_DISABLED');
  return spawn(program, args, options);
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    process.execPath,
    ['--import', path.join(f.root, 'observe.mjs'), script],
    { cwd: f.root, encoding: 'utf8', timeout: 60000 },
  );
  passed({ ...result, output: `${result.stdout}${result.stderr}` });
});

test('normal hook is only the selected source gate, with no stash or config runner', () => {
  const text = readFileSync(hook, 'utf8');
  assert.match(text, /node scripts\/ci\/source-commit-check\.mjs/);
  assert.doesNotMatch(text, /lint-staged|knip|npx|stash|--fix|--write/);
});

test('selected Go module syntax is checked offline without resolving dependencies or changing bytes', t => {
  const f = fixture(t);
  const source =
    'module example.invalid/owned\n\ngo 1.25.0\n\nrequire example.invalid/not-downloaded v1.0.0\n';
  f.write('processor/go.mod', source);
  passed(f.run('--', 'processor/go.mod'));
  assert.equal(
    readFileSync(path.join(f.root, 'processor/go.mod'), 'utf8'),
    source,
  );
});

test('invalid selected Go module syntax is refused', t => {
  const f = fixture(t);
  f.write(
    'processor/go.mod',
    'module example.invalid/owned\ninvalid-directive value\n',
  );
  failed(
    f.run('--', 'processor/go.mod'),
    /unknown directive|errors parsing go.mod/,
  );
});

test('staged Go module syntax checks index bytes while preserving dirty worktree bytes', t => {
  const f = fixture(t);
  f.write('processor/go.mod', 'module example.invalid/owned\n\ngo 1.25.0\n');
  f.git('add', 'processor/go.mod');
  const dirty = 'intentionally invalid unstaged module bytes\n';
  f.write('processor/go.mod', dirty);
  passed(f.run('--staged', '--', 'processor/go.mod'));
  assert.equal(
    readFileSync(path.join(f.root, 'processor/go.mod'), 'utf8'),
    dirty,
  );
});

test('selected license CSV text is checked without changing source bytes', t => {
  const f = fixture(t);
  const text = 'example.invalid/owned,https://example.invalid/LICENSE,MIT\n';
  f.write('docs/licenses.csv', text);
  passed(f.run('--', 'docs/licenses.csv'));
  assert.equal(
    readFileSync(path.join(f.root, 'docs/licenses.csv'), 'utf8'),
    text,
  );
  f.write('docs/licenses.csv', Buffer.from([0xff]));
  failed(f.run('--', 'docs/licenses.csv'), /invalid UTF-8 source/);
});

function stagedDeletion(f, name) {
  f.write(name, 'plain text\n');
  f.git('add', '-f', name);
  f.git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '--no-gpg-sign',
    '-m',
    'fixture',
  );
  f.git('rm', '--quiet', name);
}

test('Java, SHA-256 list, Yarn patch and example settings files get the text checks when added or deleted', t => {
  for (const name of [
    'reader/Main.java',
    'reader/dependencies.sha256',
    '.yarn/patches/zod-npm-4.6.7.patch',
    'agent/env.example',
    'agent/env.journald.example',
  ]) {
    const f = fixture(t);
    f.write(name, 'plain text\n');
    f.git('add', name);
    passed(f.run());
    stagedDeletion(f, name);
    passed(f.run());
    f.write(name, Buffer.from([0xff]));
    failed(f.run('--', name), /invalid UTF-8 source/);
    f.write(name, '<<<<<<< ours\n');
    failed(f.run('--', name), /unresolved merge markers/);
  }
});

test('credential-like Java, SHA-256 and patch names are refused when added or deleted', t => {
  for (const name of [
    'secrets/Main.java',
    'private/list.sha256',
    '.env.java',
    'credentials.java',
    'app-secrets.sha256',
    'id_rsa.java',
    'server.pem.sha256',
    '.yarn/patches/secrets.patch',
    '.yarn/patches/app-secrets.patch',
    '.yarn/patches/server.pem.patch',
    '.yarn/patches/id_rsa.patch',
    'private/zod.patch',
    '.env.patch',
    'secrets/env.example',
  ]) {
    const f = fixture(t);
    f.write(name, 'plain text\n');
    f.git('add', '-f', name);
    failed(f.run(), /credential-like path refused/);
    stagedDeletion(f, name);
    failed(f.run(), /credential-like path refused/);
  }
});

test('an unknown file type is refused when added or deleted', t => {
  const f = fixture(t);
  f.write('reader/unknown.bin', 'plain text\n');
  f.git('add', 'reader/unknown.bin');
  failed(f.run(), /unsupported selection/);
  stagedDeletion(f, 'reader/unknown.bin');
  failed(f.run(), /unsupported selection/);
});

test('a patch outside .yarn/patches is refused when added or deleted', t => {
  for (const name of [
    'reader/fix.patch',
    '.yarn/fix.patch',
    '.yarn/patches/nested/fix.patch',
    'packages/api/.yarn/patches/fix.patch',
  ]) {
    const f = fixture(t);
    f.write(name, 'plain text\n');
    f.git('add', '-f', name);
    failed(f.run(), /unsupported selection/);
    stagedDeletion(f, name);
    failed(f.run(), /unsupported selection/);
  }
});
