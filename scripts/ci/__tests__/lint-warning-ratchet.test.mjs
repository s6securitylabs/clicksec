import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  collectMaxWarnings,
  compare,
  run,
} from '../lint-warning-ratchet.mjs';

/** Builds a throwaway workspace: { pkgName: { lint: '...' } }. */
function fixture(packages, workspaces = ['packages/*']) {
  const root = mkdtempSync(path.join(tmpdir(), 'lint-warning-ratchet-'));
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'root', private: true, workspaces }),
  );
  for (const [pkg, spec] of Object.entries(packages)) {
    const dir = path.join(root, 'packages', pkg);
    mkdirSync(dir, { recursive: true });
    const pkgJson = { name: pkg };
    if (spec && Object.prototype.hasOwnProperty.call(spec, 'lint')) {
      pkgJson.scripts = { lint: spec.lint };
    }
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkgJson));
  }
  test.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('at recorded ceilings compare is quiet', () => {
  const current = { api: 357, app: 663, cli: 9 };
  assert.deepEqual(compare(current, current), {
    failed: false,
    improved: false,
    messages: [],
  });
});

test('a live ceiling above baseline fails', () => {
  const { failed, messages } = compare({ cli: 10 }, { cli: 9 });
  assert.equal(failed, true);
  assert.match(messages.join('\n'), /^x cli: 10 > baseline 9/m);
});

test('a live ceiling below baseline warns but does not fail', () => {
  const { failed, improved, messages } = compare({ cli: 8 }, { cli: 9 });
  assert.equal(failed, false);
  assert.equal(improved, true);
  assert.match(messages.join('\n'), /^! cli: 8 < baseline 9/m);
});

test('a baselined package that vanished is a hard error, not a free pass', () => {
  const { failed, messages } = compare({}, { cli: 9 });
  assert.equal(failed, true);
  assert.match(messages.join('\n'), /not a workspace package any more/);
});

test('a baselined package whose lint script dropped its ceiling is a hard error', () => {
  const root = fixture({
    cli: { lint: 'npx eslint . --ext .ts,.tsx' },
  });
  const current = collectMaxWarnings(root);
  const { failed, messages } = compare(current, { cli: 9 });
  assert.equal(failed, true);
  assert.match(messages.join('\n'), /dropped|no longer carries a numeric/i);
  assert.match(messages.join('\n'), /cli/);
});

test('a workspace package with no lint script is omitted, not recorded as zero', () => {
  const root = fixture({
    cli: { lint: 'npx eslint . --max-warnings 9' },
    'otel-collector': {},
  });
  const current = collectMaxWarnings(root);
  assert.deepEqual(current, { cli: 9 });
  assert.equal('otel-collector' in current, false);
});

test('main exits non-zero when zero packages are collected', () => {
  const root = fixture({
    'otel-collector': {},
  });
  mkdirSync(path.join(root, 'docs/clicksec'), { recursive: true });
  writeFileSync(
    path.join(root, 'docs/clicksec/lint-warning-baseline.json'),
    '{}\n',
  );
  const logs = [];
  const status = run(root, ['node', 'lint-warning-ratchet.mjs'], {
    log: msg => logs.push(String(msg)),
    warn: msg => logs.push(String(msg)),
    error: msg => logs.push(String(msg)),
  });
  assert.notEqual(status, 0);
  assert.equal(
    logs.some(line => /ratchet ok: all ceilings at baseline/i.test(line)),
    false,
  );
});

test('the committed baseline is not already breached by the real repo', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const baseline = JSON.parse(
    readFileSync(
      path.join(repoRoot, 'docs/clicksec/lint-warning-baseline.json'),
      'utf8',
    ),
  );
  // Only asserts not-above-baseline: below-baseline is a deliberate warn.
  assert.equal(compare(collectMaxWarnings(repoRoot), baseline).failed, false);
});

test('the tracked markdown records every JSON ceiling', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const baseline = JSON.parse(
    readFileSync(
      path.join(repoRoot, 'docs/clicksec/lint-warning-baseline.json'),
      'utf8',
    ),
  );
  const markdown = readFileSync(
    path.join(repoRoot, 'docs/clicksec/lint-warning-baseline.md'),
    'utf8',
  );
  for (const [pkg, ceiling] of Object.entries(baseline)) {
    assert.match(
      markdown,
      new RegExp(`${pkg}[\\s\\S]{0,80}${ceiling}`),
      `${pkg} ceiling ${ceiling} missing from lint-warning-baseline.md`,
    );
  }
});
