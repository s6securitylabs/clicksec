import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  formatReport,
  parseCount,
  parseDivergence,
  runGit,
} from '../upstream-divergence.mjs';

const recent = '2026-08-13T06:00:00.000Z';
const old = '2026-07-01T00:00:00.000Z';

const raw = {
  upstreamSha: 'abc123\n',
  localRef: 'agent/clickstack-foundation\n',
  localSha: 'def456\n',
  ahead: '17\n',
  behind: '8\n',
  mergeBase: 'b9430a625c2bf7938c467b84dc6f20c891e571fa\n',
  changedFiles: 'Makefile\npackage.json\n.github/workflows/pr-check.yml\n',
  fetchedAt: recent,
  measuredAt: recent,
};

test('parseDivergence produces every documented key', () => {
  const report = parseDivergence(raw);
  for (const key of [
    'upstream_ref',
    'upstream_sha',
    'local_ref',
    'local_sha',
    'ahead',
    'behind',
    'merge_base',
    'changed_files',
    'fetched_at',
    'measured_at',
    'stale',
  ]) {
    assert.ok(key in report, `missing key ${key}`);
  }
  assert.equal(report.upstream_ref, 'hyperdx-upstream/main');
  assert.equal(report.upstream_sha, 'abc123');
  assert.equal(report.ahead, 17);
  assert.equal(report.behind, 8);
  assert.equal(report.stale, false);
});

test('changed_files is returned sorted regardless of input order', () => {
  const report = parseDivergence({
    ...raw,
    changedFiles: 'zeta.md\nalpha.md\nBeta.md\n',
  });
  assert.deepEqual(report.changed_files, ['Beta.md', 'alpha.md', 'zeta.md']);
});

test('stale is true when fetched_at is older than seven days', () => {
  const stale = parseDivergence({
    ...raw,
    fetchedAt: old,
    measuredAt: recent,
  });
  assert.equal(stale.stale, true);
  const fresh = parseDivergence({
    ...raw,
    fetchedAt: recent,
    measuredAt: recent,
  });
  assert.equal(fresh.stale, false);
});

test('formatReport surfaces staleness in the summary', () => {
  const report = parseDivergence({
    ...raw,
    fetchedAt: old,
    measuredAt: recent,
  });
  const summary = formatReport(report);
  assert.match(summary, /STALE/);
  assert.match(summary.split('\n')[0], /STALE/);
});

test('a failed git invocation raises rather than yielding a zero count', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  assert.throws(
    () => runGit(repoRoot, ['rev-parse', 'refs/clicksec-no-such-ref']),
    /failed/,
  );
  assert.throws(() => parseCount('', 'ahead'), /not a non-negative integer/);
  assert.throws(() => parseCount('not-a-number', 'behind'), /not a non-negative integer/);
});

test('fetched_at resolves refs through git-dir so worktrees work', () => {
  const source = readFileSync(
    path.join(import.meta.dirname, '../upstream-divergence.mjs'),
    'utf8',
  );
  assert.match(source, /rev-parse', '--git-dir'/);
  assert.match(source, /rev-parse', '--git-common-dir'/);
  assert.match(source, /--git-path/);
});

test('the script contains no ref-writing git subcommand invocation', () => {
  const source = readFileSync(
    path.join(import.meta.dirname, '../upstream-divergence.mjs'),
    'utf8',
  );
  for (const needle of [
    'push',
    'merge ',
    'rebase',
    'reset',
    'checkout',
    'update-ref',
    'branch -',
  ]) {
    assert.equal(
      source.includes(needle),
      false,
      `ref-writing token found: ${JSON.stringify(needle)}`,
    );
  }
});
