#!/usr/bin/env node
/**
 * Decide whether a deployed release may be called accepted.
 *
 *   node scripts/clicksec/release-acceptance.mjs --new > results.json
 *   node scripts/clicksec/release-acceptance.mjs results.json
 *
 * The first form prints a blank results file with every check marked "not-run".
 * The second reads a filled-in file. It ends with exit code 0 only when the
 * release is accepted, 1 when it is not, and 2 when the file cannot be read.
 * How to do each check is in docs/clicksec/release-walkthrough.md.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Every check a release needs. This is the only list; add new checks here. */
export const REQUIRED_CHECKS = [
  {
    name: 'installed-version',
    state: 'Installed',
    title: 'The running release is the one that was meant to be installed',
  },
  {
    name: 'api-health',
    state: 'Backend checked',
    title: 'The API answers its health check',
  },
  {
    name: 'record-intake',
    state: 'Backend checked',
    title: 'A test record sent through the normal intake is taken in',
  },
  {
    name: 'password-sign-in',
    state: 'Browser checked',
    title: 'Signing in with a password',
  },
  {
    name: 'search-old-records',
    state: 'Browser checked',
    title: 'Searching records from before the release',
  },
  {
    name: 'search-new-records',
    state: 'Browser checked',
    title: 'Searching records from after the release',
  },
  {
    name: 'open-event',
    state: 'Browser checked',
    title: 'Opening an event',
  },
  {
    name: 'scheduled-detection-to-case',
    state: 'Browser checked',
    title:
      'A scheduled detection finds something and it is followed into a case',
  },
];

export const STATES = [...new Set(REQUIRED_CHECKS.map(({ state }) => state))];
const RESULTS = ['passed', 'failed', 'not-run'];

const show = value => JSON.stringify(value) ?? 'nothing';
const isText = value => typeof value === 'string' && value.trim() !== '';

export const blankResults = () => ({
  release: '',
  checks: REQUIRED_CHECKS.map(({ name }) => ({
    name,
    result: 'not-run',
    note: '',
  })),
});

/**
 * Work out the decision from the individual results. Anything the file claims
 * about the decision itself, such as "accepted": true, is never used.
 */
export function decide(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record))
    throw new Error('the results file must hold one JSON object');
  const entries = Array.isArray(record.checks) ? record.checks : [];
  const problems = [];
  if (!isText(record.release))
    problems.push('The file does not say which release was checked.');
  if (!Array.isArray(record.checks))
    problems.push('The file has no list of checks.');

  const checks = REQUIRED_CHECKS.map(check => {
    const found = entries.filter(entry => entry?.name === check.name);
    let result = 'missing';
    if (found.length > 1) result = 'listed more than once';
    else if (found.length === 1)
      result = RESULTS.includes(found[0].result)
        ? found[0].result
        : `unknown result ${show(found[0].result)}`;
    return { ...check, result, note: found[0]?.note };
  });
  // A misspelt name also leaves the real check missing. Saying so here shows why.
  for (const entry of entries)
    if (!REQUIRED_CHECKS.some(({ name }) => name === entry?.name))
      problems.push(`${show(entry?.name)} is not the name of a check.`);

  const states = STATES.map(state => ({
    state,
    complete: checks
      .filter(check => check.state === state)
      .every(({ result }) => result === 'passed'),
  }));
  return {
    release: isText(record.release) ? record.release : 'unknown',
    accepted: !problems.length && states.every(({ complete }) => complete),
    states,
    checks,
    problems,
    claimed: record.accepted,
  };
}

export function report({
  release,
  accepted,
  states,
  checks,
  problems,
  claimed,
}) {
  const lines = [`Release: ${release}`];
  for (const { state, complete } of states) {
    lines.push('', `${state}: ${complete ? 'yes' : 'no'}`);
    for (const { name, title, result, note } of checks.filter(
      check => check.state === state,
    ))
      lines.push(
        `  ${result}: ${title} (${name})${isText(note) ? ` - ${note}` : ''}`,
      );
  }
  lines.push('');
  for (const problem of problems) lines.push(`Problem: ${problem}`);
  if (claimed !== undefined)
    lines.push(
      `The file says "accepted": ${show(claimed)}. That is ignored; only the checks count.`,
    );
  const unmet = checks.filter(({ result }) => result !== 'passed');
  lines.push(
    accepted
      ? 'ACCEPTED: every required check passed.'
      : `NOT ACCEPTED${unmet.length ? `: ${unmet.map(({ name, result }) => `${name} (${result})`).join(', ')}` : ''}`,
  );
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [argument, ...extra] = process.argv.slice(2);
  try {
    if (!argument || extra.length)
      throw new Error('usage: release-acceptance.mjs --new | <results.json>');
    if (argument === '--new')
      console.log(JSON.stringify(blankResults(), null, 2));
    else {
      const decision = decide(JSON.parse(readFileSync(argument, 'utf8')));
      console.log(report(decision));
      process.exitCode = decision.accepted ? 0 : 1;
    }
  } catch (error) {
    console.error(`release-acceptance: ${error.message}`);
    process.exitCode = 2;
  }
}
