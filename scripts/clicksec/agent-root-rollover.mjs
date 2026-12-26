#!/usr/bin/env node
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';

const require = createRequire(import.meta.url);
const values = new Map();
let apply = false;
let invalid = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index++) {
  const argument = args[index];
  if (argument === '--apply' && !apply) apply = true;
  else if (
    [
      '--descriptor',
      '--operation',
      '--deadline',
      '--receipt-max-age-ms',
      '--actor',
      '--reason',
      '--expected-stage',
      '--expected-stage-generation',
      '--expected-revision',
      '--expected-policy-digest',
      '--expected-cohort-digest',
    ].includes(argument) &&
    !values.has(argument) &&
    args[index + 1] &&
    !args[index + 1].startsWith('--')
  )
    values.set(argument, args[++index]);
  else invalid = true;
}
const descriptorFile = values.get('--descriptor');
const operation = values.get('--operation');
const actorId = values.get('--actor');
const reason = values.get('--reason');
const deadline = new Date(values.get('--deadline') ?? 'invalid');
const age = values.get('--receipt-max-age-ms');
const expectedPolicyDigest = values.get('--expected-policy-digest');
const expectedCohortDigest = values.get('--expected-cohort-digest');
const expectedStage = values.get('--expected-stage');
const expectedGeneration = values.get('--expected-stage-generation');
const expectedRevision = values.get('--expected-revision');
if (
  invalid ||
  !descriptorFile ||
  !isAbsolute(descriptorFile) ||
  !['begin', 'advance'].includes(operation) ||
  !actorId ||
  !/^[a-zA-Z0-9@._:-]{1,128}$/.test(actorId) ||
  !reason?.trim() ||
  reason.trim().length > 500 ||
  !process.env.MONGO_URI ||
  (apply && !/^[0-9a-f]{64}$/.test(expectedPolicyDigest ?? '')) ||
  (apply &&
    operation === 'begin' &&
    !/^[0-9a-f]{64}$/.test(expectedCohortDigest ?? '')) ||
  (apply &&
    operation === 'advance' &&
    (!['overlap', 'converge', 'retire'].includes(expectedStage) ||
      !/^[1-3]$/.test(expectedGeneration ?? '') ||
      !/^(0|[1-9][0-9]*)$/.test(expectedRevision ?? '') ||
      !Number.isSafeInteger(Number(expectedRevision)))) ||
  (operation === 'begin' &&
    (!Number.isFinite(deadline.getTime()) ||
      !/^[1-9][0-9]*$/.test(age ?? '') ||
      !Number.isSafeInteger(Number(age)) ||
      Number(age) < 1000 ||
      Number(age) > 3600000)) ||
  (operation === 'advance' &&
    (values.has('--deadline') || values.has('--receipt-max-age-ms')))
) {
  process.stderr.write(
    'Usage: MONGO_URI=... agent-root-rollover.mjs --descriptor PRIVATE_V2_JSON --operation begin|advance --actor ACTOR --reason REASON [begin: --deadline UTC_ISO --receipt-max-age-ms AGE] [--apply --expected-policy-digest HASH; begin: --expected-cohort-digest HASH; advance: --expected-stage STAGE --expected-stage-generation GENERATION --expected-revision REVISION]\n',
  );
  process.exitCode = 2;
} else {
  const mongoose = require(
    fileURLToPath(
      new URL('../../node_modules/mongoose/index.js', import.meta.url),
    ),
  );
  try {
    const binding = require(
      fileURLToPath(
        new URL(
          '../../packages/api/build/services/clicksecPrivateBindingFile.js',
          import.meta.url,
        ),
      ),
    );
    const config = require(
      fileURLToPath(
        new URL(
          '../../packages/api/build/fleet/connectionConfig.js',
          import.meta.url,
        ),
      ),
    );
    const runtime = require(
      fileURLToPath(
        new URL(
          '../../packages/api/build/fleet/rootRollover.js',
          import.meta.url,
        ),
      ),
    );
    const policy = config.parseConnectionConfig(
      JSON.parse(await binding.readClicksecPrivateBindingFile(descriptorFile)),
    );
    if (policy.version !== 2)
      throw new Error('Explicit version 2 descriptor required');
    await mongoose.connect(process.env.MONGO_URI);
    const operator = { actorId, reason: reason.trim() };
    const result =
      operation === 'begin'
        ? await (apply
            ? runtime.beginRootRollover(
                policy,
                { deadline, receiptMaxAgeMs: Number(age) },
                operator,
                {
                  policyDigest: expectedPolicyDigest,
                  cohortDigest: expectedCohortDigest,
                },
              )
            : runtime.previewRootRolloverBegin(policy, {
                deadline,
                receiptMaxAgeMs: Number(age),
              }))
        : await runtime.advanceRootRollover(
            policy,
            apply,
            operator,
            apply
              ? {
                  stage: expectedStage,
                  stageGeneration: Number(expectedGeneration),
                  revision: Number(expectedRevision),
                  policyDigest: expectedPolicyDigest,
                }
              : undefined,
          );
    process.stdout.write(
      JSON.stringify(
        { mode: apply ? 'applied' : 'preview', ...result },
        null,
        2,
      ) + '\n',
    );
  } catch {
    process.stderr.write(
      'Root rollover incomplete. Review durable cohort, exact material, genuine deadline, native member proofs and privileged audits before retrying.\n',
    );
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
