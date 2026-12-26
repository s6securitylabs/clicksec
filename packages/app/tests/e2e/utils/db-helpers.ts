/**
 * Direct MongoDB access helpers for full-stack E2E tests. Only usable in
 * full-stack mode (real Mongo via docker-compose) — there is no database in
 * local mode, so callers must gate on `{ tag: ['@full-stack'] }`.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';

/**
 * Run a mongosh script against the e2e MongoDB container by piping the script
 * through stdin. Using stdin (rather than `--eval "<...>"`) avoids having to
 * escape quotes in the script body, so callers can pass multi-line JavaScript
 * with string literals verbatim.
 *
 * `execFileSync` with an argument array rather than a shell string: the project
 * slug comes from an env var, and with no shell nothing in it can be read as a
 * metacharacter.
 *
 * Requires the project and Compose snapshot supplied by the lifecycle owner.
 */
export function runMongoshScript(script: string): string {
  const project = process.env.CLICKSEC_TEST_PROJECT;
  const dockerComposeFile = process.env.COMPOSE_FILE;
  if (!project || !dockerComposeFile) {
    throw new Error('MongoDB E2E helpers require the test lifecycle owner');
  }
  if (!fs.existsSync(dockerComposeFile)) {
    throw new Error(`Owned Compose snapshot not found at ${dockerComposeFile}`);
  }

  return execFileSync(
    'docker',
    [
      'compose',
      '-p',
      project,
      '-f',
      dockerComposeFile,
      'exec',
      '-T',
      'db',
      'mongosh',
      '--quiet',
    ],
    {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      input: script,
    },
  );
}

/**
 * Sets a boolean field directly on the (single, seeded) e2e team document.
 * There's no settings UI or API endpoint for team feature flags yet, so
 * direct DB writes are the only way to toggle them for a test.
 *
 * This app only ever has one team per deployment (`/register/password`
 * 409s with `teamAlreadyExists` once any team exists — see
 * `isTeamExisting` in packages/api/src/controllers/team.ts), so there's
 * nothing to scope by. Tests that toggle a flag here should still avoid
 * racing each other — e.g. via `test.describe.serial(...)` — since
 * `fullyParallel: true` lets tests in the same file run concurrently.
 */
export function setTeamFlag(flagName: string, value: boolean): void {
  runMongoshScript(`
use('hyperdx-e2e');
db.teams.updateOne({}, { $set: { [${JSON.stringify(flagName)}]: ${JSON.stringify(value)} } });
`);
}
