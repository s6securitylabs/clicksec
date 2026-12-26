#!/usr/bin/env node
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const [command, teamId, generation, reason] = process.argv.slice(2);
if (
  !['provision', 'rotate', 'recover'].includes(command) ||
  (command !== 'recover' && !/^[a-f0-9]{24}$/.test(teamId ?? '')) ||
  (command === 'rotate' &&
    (!/^[1-9][0-9]*$/.test(generation ?? '') ||
      !Number.isSafeInteger(Number(generation)) ||
      !reason?.trim() ||
      reason.trim().length > 500)) ||
  (command === 'recover' && teamId !== undefined) ||
  process.argv.length >
    (command === 'rotate' ? 6 : command === 'recover' ? 3 : 4)
) {
  process.stderr.write(
    'Usage: managed-team.mjs provision TEAM_ID | rotate TEAM_ID EXPECTED_GENERATION REASON | recover\n',
  );
  process.exitCode = 2;
} else {
  try {
    const runtime = require(
      fileURLToPath(
        new URL(
          '../../packages/api/build/services/provisioning/managedProvisioningRuntime.js',
          import.meta.url,
        ),
      ),
    );
    await runtime.runManagedProvisioning({
      command,
      ...(teamId ? { teamId } : {}),
      ...(command === 'rotate'
        ? { expectedGeneration: Number(generation), reason: reason.trim() }
        : {}),
    });
    process.stdout.write('Managed team operation completed.\n');
  } catch {
    process.stderr.write(
      'Managed team operation incomplete. Check private configuration and retry the recorded operation.\n',
    );
    process.exitCode = 1;
  }
}
