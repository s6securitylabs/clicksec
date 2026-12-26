#!/usr/bin/env node
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const values = new Map();
let apply = false;
let invalid = false;
for (let index = 0; index < args.length; index++) {
  const argument = args[index];
  if (argument === '--apply' && !apply) apply = true;
  else if (['--team', '--user', '--expected-version', '--reason'].includes(argument) &&
           !values.has(argument) && args[index + 1] && !args[index + 1].startsWith('--')) {
    values.set(argument, args[++index]);
  } else invalid = true;
}
const teamId = values.get('--team');
const userId = values.get('--user');
const version = values.get('--expected-version');
const reason = values.get('--reason');
if (invalid || !/^[a-f0-9]{24}$/i.test(teamId ?? '') || !/^[a-f0-9]{24}$/i.test(userId ?? '') ||
    !/^(0|[1-9][0-9]*)$/.test(version ?? '') || !Number.isSafeInteger(Number(version)) ||
    !reason?.trim() || reason.trim().length > 500 || !process.env.MONGO_URI) {
  process.stderr.write('Usage: MONGO_URI=... bootstrap-owner.mjs --team TEAM_ID --user USER_ID --expected-version VERSION --reason REASON [--apply]\n');
  process.exitCode = 2;
} else {
  const mongoose = require(fileURLToPath(new URL('../../node_modules/mongoose/index.js', import.meta.url)));
  try {
    const runtime = require(fileURLToPath(new URL('../../packages/api/build/governance/ownerBootstrap.js', import.meta.url)));
    await mongoose.connect(process.env.MONGO_URI);
    const input = { teamId, userId, expectedVersion: Number(version), reason: reason.trim() };
    const result = await (apply ? runtime.applyOwnerBootstrap(input) : runtime.previewOwnerBootstrap(input));
    process.stdout.write(JSON.stringify({ mode: apply ? 'applied' : 'preview', ...result }, null, 2) + '\n');
  } catch {
    process.stderr.write('Owner bootstrap incomplete. Review the team version, owned member and privileged audit before retrying.\n');
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
