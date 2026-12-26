import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_CHECKS,
  blankResults,
  decide,
  report,
} from '../../clicksec/release-acceptance.mjs';

const script = fileURLToPath(
  new URL('../../clicksec/release-acceptance.mjs', import.meta.url),
);
const fixture = name =>
  fileURLToPath(
    new URL(`./fixtures/release-acceptance/${name}`, import.meta.url),
  );
const run = (...args) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const allPassed = () => ({
  release: '0.0.0-test',
  checks: REQUIRED_CHECKS.map(({ name }) => ({ name, result: 'passed' })),
});
const complete = decision =>
  Object.fromEntries(
    decision.states.map(({ state, complete }) => [state, complete]),
  );

test('accepts a release only when every required check passed', () => {
  const decision = decide(allPassed());
  assert.equal(decision.accepted, true);
  assert.match(report(decision), /^ACCEPTED: every required check passed\.$/m);
});

for (const { name, state } of REQUIRED_CHECKS)
  test(`${name} is needed, and the other results are kept`, () => {
    const change = {
      failed: checks =>
        checks.map(c => (c.name === name ? { ...c, result: 'failed' } : c)),
      'not-run': checks =>
        checks.map(c => (c.name === name ? { ...c, result: 'not-run' } : c)),
      missing: checks => checks.filter(c => c.name !== name),
      'unknown result "pased"': checks =>
        checks.map(c => (c.name === name ? { ...c, result: 'pased' } : c)),
      'unknown result true': checks =>
        checks.map(c => (c.name === name ? { ...c, result: true } : c)),
      'listed more than once': checks => [
        ...checks,
        { name, result: 'passed' },
      ],
    };
    for (const [result, apply] of Object.entries(change)) {
      const record = allPassed();
      record.checks = apply(record.checks);
      const decision = decide(record);
      assert.equal(decision.accepted, false, result);
      assert.deepEqual(
        decision.checks
          .filter(c => c.result !== 'passed')
          .map(c => [c.name, c.result]),
        [[name, result]],
      );
      // Only the state this check belongs to is incomplete.
      for (const [other, done] of Object.entries(complete(decision)))
        assert.equal(done, other !== state, `${result}: ${other}`);
      const text = report(decision);
      assert.ok(text.includes(`NOT ACCEPTED: ${name} (${result})`), text);
      assert.equal(
        text.match(/^ {2}passed: /gm).length,
        REQUIRED_CHECKS.length - 1,
      );
    }
  });

test('a misspelt check name is refused and named', () => {
  const record = allPassed();
  record.checks.find(c => c.name === 'open-event').name = 'open-evnt';
  const text = report(decide(record));
  assert.match(text, /"open-evnt" is not the name of a check/);
  assert.match(text, /NOT ACCEPTED: open-event \(missing\)/);
});

test('an extra unknown check, or no release name, is refused', () => {
  const extra = allPassed();
  extra.checks.push({ name: 'something-else', result: 'passed' });
  assert.equal(decide(extra).accepted, false);
  assert.equal(decide({ ...allPassed(), release: ' ' }).accepted, false);
  for (const checks of [undefined, {}, [], [null]])
    assert.equal(decide({ ...allPassed(), checks }).accepted, false);
});

test('refuses the record of 18 October exactly as it was written', () => {
  const file = fixture('2026-10-18-recorded.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).accepted, true);
  const { status, stdout } = run(file);
  assert.equal(status, 1);
  assert.match(stdout, /"accepted": true\. That is ignored/);
  assert.match(stdout, /^NOT ACCEPTED: .*password-sign-in \(missing\)/m);
  assert.match(stdout, /scheduled-detection-to-case \(missing\)/);
});

test('refuses the results of 18 October and keeps the ones that passed', () => {
  const { status, stdout } = run(fixture('2026-10-18-as-checks.json'));
  assert.equal(status, 1);
  assert.match(stdout, /^Installed: yes$/m);
  assert.match(stdout, /^Backend checked: yes$/m);
  assert.match(stdout, /^Browser checked: no$/m);
  assert.match(stdout, /^ {2}passed: .*\(record-intake\)/m);
  assert.match(stdout, /^NOT ACCEPTED: password-sign-in \(not-run\)/m);
  assert.match(stdout, /scheduled-detection-to-case \(not-run\)$/m);
});

test('the command reports by exit code and never accepts a blank file', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'release-acceptance-'));
  try {
    const file = path.join(folder, 'results.json');
    const blank = run('--new');
    assert.equal(blank.status, 0);
    assert.deepEqual(JSON.parse(blank.stdout), blankResults());
    writeFileSync(file, blank.stdout);
    assert.equal(run(file).status, 1);
    writeFileSync(file, JSON.stringify(allPassed()));
    assert.equal(run(file).status, 0);
    for (const broken of ['{', 'null', '[]', '"accepted"']) {
      writeFileSync(file, broken);
      assert.equal(run(file).status, 2, broken);
    }
    assert.equal(run().status, 2);
    assert.equal(run(path.join(folder, 'absent.json')).status, 2);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the walk-through explains every required check', () => {
  const guide = readFileSync(
    new URL('../../../docs/clicksec/release-walkthrough.md', import.meta.url),
    'utf8',
  );
  for (const { name } of REQUIRED_CHECKS)
    assert.ok(guide.includes(`\`${name}\``), `${name} is not in the guide`);
});
