#!/usr/bin/env node
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const values = new Map();
let apply = false;
let invalid = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index++) {
  const argument = args[index];
  if (argument === '--apply' && !apply) apply = true;
  else if (['--team', '--instance', '--expected-generation', '--reason'].includes(argument) &&
           !values.has(argument) && args[index + 1] && !args[index + 1].startsWith('--')) values.set(argument, args[++index]);
  else invalid = true;
}
const teamId = values.get('--team');
const instanceUid = values.get('--instance');
const generation = values.get('--expected-generation');
const reason = values.get('--reason');
if (invalid || !/^[a-f0-9]{24}$/.test(teamId ?? '') || !/^[a-f0-9]{32}$/.test(instanceUid ?? '') ||
    !/^(0|[1-9][0-9]*)$/.test(generation ?? '') || !Number.isSafeInteger(Number(generation)) ||
    Number(generation) >= Number.MAX_SAFE_INTEGER || !reason?.trim() || reason.trim().length > 500 || !process.env.MONGO_URI) {
  process.stderr.write('Usage: MONGO_URI=... agent-certificate.mjs --team TEAM_ID --instance INSTANCE_UID --expected-generation GENERATION --reason REASON [--apply]\n');
  process.exitCode = 2;
} else {
  const mongoose = require(fileURLToPath(new URL('../../node_modules/mongoose/index.js', import.meta.url)));
  try {
    const runtime = require(fileURLToPath(new URL('../../packages/api/build/fleet/certificateManagement.js', import.meta.url)));
    await mongoose.connect(process.env.MONGO_URI);
    const input = { teamId, instanceUid, expectedGeneration: Number(generation), reason: reason.trim() };
    const result = await (apply ? runtime.revokeAgentCertificate(input) : runtime.previewAgentCertificateRevocation(input));
    process.stdout.write(JSON.stringify({ mode: apply ? 'revoked' : 'preview', ...result }, null, 2) + '\n');
  } catch {
    process.stderr.write('Agent certificate operation incomplete. Review owned enrollment, current generation and privileged audit before retrying.\n');
    process.exitCode = 1;
  } finally { await mongoose.disconnect(); }
}
