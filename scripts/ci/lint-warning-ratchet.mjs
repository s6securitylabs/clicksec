#!/usr/bin/env node
/**
 * Lint-warning ratchet: per-package ESLint `--max-warnings` ceilings may
 * only go down.
 * Above baseline -> fail (a ceiling was raised; put it back).
 * Below baseline -> warn only (run `yarn lint-warnings:update` to lock the
 *   improvement in). Non-fatal so an improving change can never turn the
 *   branch red.
 * A baselined package whose lint script lost its numeric ceiling, or which
 *   vanished from the workspace, is a hard error — enforcement disappearing
 *   is not an improvement.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { discoverPackages } from './ratchet.mjs';

const MAX_WARNINGS_RE = /--max-warnings(?:\s+|=)(\d+)/;

/**
 * Per-package ESLint `--max-warnings` ceilings, keyed by package dir name.
 * A package with no `lint` script is omitted. A package whose `lint` script
 * exists but carries no numeric ceiling is recorded as `null` so compare()
 * can treat a dropped ceiling as a hard error rather than an absence.
 */
export function collectMaxWarnings(root) {
  const current = {};
  for (const [name, dir] of [...discoverPackages(root)].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const pkg = JSON.parse(
      readFileSync(path.join(dir, 'package.json'), 'utf8'),
    );
    const lint = pkg.scripts?.lint;
    if (typeof lint !== 'string') continue;
    const match = lint.match(MAX_WARNINGS_RE);
    current[name] = match ? Number(match[1]) : null;
  }
  return current;
}

/** @returns {{failed: boolean, improved: boolean, messages: string[]}} */
export function compare(current, baseline) {
  const messages = [];
  let failed = false;
  let improved = false;

  for (const pkg of Object.keys(baseline)) {
    if (!(pkg in current)) {
      failed = true;
      messages.push(
        `x ${pkg}: in the baseline but not a workspace package any more — drop it from the baseline if that's intended`,
      );
    } else if (typeof current[pkg] !== 'number') {
      failed = true;
      messages.push(
        `x ${pkg}: lint script no longer carries a numeric --max-warnings ceiling (was ${baseline[pkg]})`,
      );
    }
  }

  for (const pkg of Object.keys(current)) {
    if (typeof current[pkg] !== 'number') continue;
    const now = current[pkg];
    const max = baseline[pkg] ?? 0;
    if (now > max) {
      failed = true;
      messages.push(
        `x ${pkg}: ${now} > baseline ${max} — do not raise the inherited warning ceiling`,
      );
    } else if (now < max) {
      improved = true;
      messages.push(
        `! ${pkg}: ${now} < baseline ${max} — run \`yarn lint-warnings:update\` to lock the improvement in`,
      );
    }
  }
  return { failed, improved, messages };
}

function numericCeilings(current) {
  return Object.fromEntries(
    Object.entries(current).filter(([, value]) => typeof value === 'number'),
  );
}

/**
 * Run the gate against `root`. Exported so the zero-package guard can be
 * exercised against a fixture without rewriting import.meta.url resolution.
 */
export function run(root, argv = process.argv, io = console) {
  const baselinePath = path.join(
    root,
    'docs/clicksec/lint-warning-baseline.json',
  );
  const current = collectMaxWarnings(root);
  const collected = numericCeilings(current);

  if (argv.includes('--update')) {
    writeFileSync(baselinePath, JSON.stringify(collected, null, 2) + '\n');
    io.log(
      `lint-warning baseline written to ${path.relative(root, baselinePath)}`,
    );
    return 0;
  }

  if (Object.keys(collected).length === 0) {
    io.error(
      'x lint-warning ratchet collected zero packages with a --max-warnings ceiling — refusing to print an all-clear',
    );
    return 1;
  }

  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const { failed, improved, messages } = compare(current, baseline);
  for (const message of messages) {
    (message.startsWith('x ') ? io.error : io.warn)(message);
  }
  if (failed) return 1;
  io.log(
    improved
      ? 'lint-warning ratchet ok: some ceilings are below baseline (see above)'
      : 'lint-warning ratchet ok: all ceilings at baseline',
  );
  return 0;
}

function main() {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  return run(root, process.argv, console);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
