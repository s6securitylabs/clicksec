import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveWorkspaceTool } from '../clicksec-workspace-preflight.mjs';

const file = (path, bytes) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
};
const pkg = (path, data) =>
  file(join(path, 'package.json'), JSON.stringify(data));
const fixture = t => {
  const root = mkdtempSync(join(tmpdir(), 'clicksec-workspace-tool-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  pkg(join(root, 'packages/api'), {
    name: '@hyperdx/api',
    devDependencies: { jest: '^30.2.0' },
  });
  pkg(join(root, 'node_modules/jest'), {
    name: 'jest',
    version: '30.2.0',
    bin: { jest: './bin/jest.js' },
  });
  file(
    join(root, 'node_modules/jest/bin/jest.js'),
    'console.log("launched one real test process");\n',
  );
  return root;
};

test('hoisted workspace Jest resolves and its actual executable launches', t => {
  const root = fixture(t);
  const resolved = resolveWorkspaceTool(root, 'packages/api', 'jest');
  assert.equal(resolved.version, '30.2.0');
  assert.equal(
    resolved.executable,
    join(root, 'node_modules/jest/bin/jest.js'),
  );
  assert.equal(
    execFileSync(process.execPath, [resolved.executable], {
      encoding: 'utf8',
    }).trim(),
    'launched one real test process',
  );
});

test('package-local installed tool takes precedence over the hoisted version', t => {
  const root = fixture(t);
  pkg(join(root, 'packages/api/node_modules/jest'), {
    name: 'jest',
    version: '30.1.0',
    bin: './bin/jest.js',
  });
  file(
    join(root, 'packages/api/node_modules/jest/bin/jest.js'),
    'console.log("local");',
  );
  assert.equal(
    resolveWorkspaceTool(root, 'packages/api', 'jest').version,
    '30.1.0',
  );
});

test('missing executable fails preflight before any launch', t => {
  const root = fixture(t);
  rmSync(join(root, 'node_modules/jest/bin/jest.js'));
  assert.throws(
    () => resolveWorkspaceTool(root, 'packages/api', 'jest'),
    /executable is missing/u,
  );
});

test('escaping executable and workspace paths are rejected', t => {
  const root = fixture(t);
  pkg(join(root, 'node_modules/jest'), {
    name: 'jest',
    version: '30.2.0',
    bin: '../../outside.js',
  });
  file(join(root, 'outside.js'), 'throw new Error("must not run");');
  assert.throws(
    () => resolveWorkspaceTool(root, 'packages/api', 'jest'),
    /escapes project root/u,
  );
  assert.throws(
    () => resolveWorkspaceTool(root, '../elsewhere', 'jest'),
    /escapes project root/u,
  );
});

test('an explicitly selected TypeScript bin launches through the real CLI', t => {
  const root = fixture(t);
  pkg(join(root, 'packages/api'), {
    name: '@hyperdx/api',
    devDependencies: { typescript: '^6.0.3' },
  });
  pkg(join(root, 'node_modules/typescript'), {
    name: 'typescript',
    version: '6.0.3',
    bin: { tsc: './bin/tsc', tsserver: './bin/tsserver' },
  });
  file(
    join(root, 'node_modules/typescript/bin/tsc'),
    'console.log("compiler:" + process.argv.slice(2).join(","));',
  );
  assert.throws(
    () => resolveWorkspaceTool(root, 'packages/api', 'typescript'),
    /no relative executable/u,
  );
  const result = resolveWorkspaceTool(
    root,
    'packages/api',
    'typescript',
    'tsc',
  );
  assert.equal(result.binName, 'tsc');
  const output = execFileSync(
    process.execPath,
    [
      fileURLToPath(
        new URL('../clicksec-workspace-preflight.mjs', import.meta.url),
      ),
      'packages/api',
      'typescript',
      'tsc',
      '--',
      '--noEmit',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  assert.match(output, /"preflight":"PASS"/u);
  assert.match(output, /compiler:--noEmit/u);
  for (const bin of ['missing', 'constructor', '../tsc']) {
    assert.throws(() =>
      resolveWorkspaceTool(root, 'packages/api', 'typescript', bin),
    );
  }
});

test('declared tools cannot fall back to ancestor installations', t => {
  const root = fixture(t);
  const project = join(root, 'nested-project');
  pkg(join(project, 'packages/api'), {
    name: '@hyperdx/api',
    devDependencies: { jest: '^30.2.0' },
  });
  assert.throws(
    () => resolveWorkspaceTool(project, 'packages/api', 'jest'),
    /outside workspace\/root dependency topology/u,
  );
});

test('undeclared packages are refused rather than using a guessed global tool', t => {
  const root = fixture(t);
  assert.throws(
    () => resolveWorkspaceTool(root, 'packages/api', 'typescript'),
    /does not declare/u,
  );
});
