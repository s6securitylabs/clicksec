#!/usr/bin/env node
/**
 * Read-only divergence metric against hyperdx-upstream/main.
 *
 * Allowed git subcommands: fetch, rev-parse, rev-list, merge-base,
 * diff --name-only. Any non-zero git status is a hard error — a failed
 * count must never become zero.
 */
import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const UPSTREAM_REF = 'hyperdx-upstream/main';
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

export function runGit(root, args) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (exit ${result.status}): ${
        result.stderr || result.stdout || ''
      }`.trim(),
    );
  }
  return result.stdout;
}

export function parseCount(text, label) {
  const trimmed = String(text).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `${label} is not a non-negative integer: ${JSON.stringify(text)}`,
    );
  }
  return Number(trimmed);
}

export function parseDivergence(raw) {
  const changed_files = String(raw.changedFiles ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .sort();
  const fetched = new Date(raw.fetchedAt);
  const measured = new Date(raw.measuredAt);
  if (Number.isNaN(fetched.getTime()) || Number.isNaN(measured.getTime())) {
    throw new Error('fetchedAt and measuredAt must be parseable timestamps');
  }
  return {
    upstream_ref: UPSTREAM_REF,
    upstream_sha: String(raw.upstreamSha).trim(),
    local_ref: String(raw.localRef).trim(),
    local_sha: String(raw.localSha).trim(),
    ahead: parseCount(raw.ahead, 'ahead'),
    behind: parseCount(raw.behind, 'behind'),
    merge_base: String(raw.mergeBase).trim(),
    changed_files,
    fetched_at: fetched.toISOString(),
    measured_at: measured.toISOString(),
    stale: measured.getTime() - fetched.getTime() > STALE_MS,
  };
}

export function formatReport(report) {
  const staleLine = report.stale
    ? `STALE: remote-tracking ref last fetched at ${report.fetched_at} (older than 7 days)`
    : `fresh: remote-tracking ref last fetched at ${report.fetched_at}`;
  return [
    staleLine,
    `upstream ${report.upstream_ref} ${report.upstream_sha}`,
    `local ${report.local_ref} ${report.local_sha}`,
    `ahead ${report.ahead}  behind ${report.behind}  merge-base ${report.merge_base}`,
    `changed_files ${report.changed_files.length}`,
    `measured_at ${report.measured_at}`,
  ].join('\n');
}

export function gitPath(root, spec) {
  const resolved = runGit(root, ['rev-parse', '--git-path', spec]).trim();
  return path.isAbsolute(resolved) ? resolved : path.join(root, resolved);
}

export function readFetchedAt(root) {
  // Resolve through --git-dir / --git-path so linked worktrees see the
  // shared remote-tracking ref instead of a missing root .git/refs path.
  const gitDir = runGit(root, ['rev-parse', '--git-dir']).trim();
  const commonDir = runGit(root, ['rev-parse', '--git-common-dir']).trim();
  const bases = [gitDir, commonDir].map(dir =>
    path.isAbsolute(dir) ? dir : path.join(root, dir),
  );
  for (const base of bases) {
    const loose = path.join(base, 'refs/remotes/hyperdx-upstream/main');
    if (existsSync(loose)) {
      return statSync(loose).mtime.toISOString();
    }
  }
  const fetchHead = gitPath(root, 'FETCH_HEAD');
  if (existsSync(fetchHead)) {
    return statSync(fetchHead).mtime.toISOString();
  }
  throw new Error(
    'cannot determine fetched_at for hyperdx-upstream/main — no loose ref or FETCH_HEAD',
  );
}

export function measure(root) {
  const upstreamSha = runGit(root, ['rev-parse', UPSTREAM_REF]);
  const localRef = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const localSha = runGit(root, ['rev-parse', 'HEAD']);
  const ahead = runGit(root, [
    'rev-list',
    '--count',
    'HEAD',
    `^${UPSTREAM_REF}`,
  ]);
  const behind = runGit(root, [
    'rev-list',
    '--count',
    UPSTREAM_REF,
    '^HEAD',
  ]);
  const mergeBase = runGit(root, ['merge-base', 'HEAD', UPSTREAM_REF]);
  const changedFiles = runGit(root, [
    'diff',
    '--name-only',
    `${mergeBase.trim()}`,
    'HEAD',
  ]);
  return parseDivergence({
    upstreamSha,
    localRef,
    localSha,
    ahead,
    behind,
    mergeBase,
    changedFiles,
    fetchedAt: readFetchedAt(root),
    measuredAt: new Date().toISOString(),
  });
}

function main() {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  if (!process.argv.includes('--no-fetch')) {
    runGit(root, ['fetch', 'hyperdx-upstream', 'main']);
  }
  const report = measure(root);
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReport(report)}\n`);
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
