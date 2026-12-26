import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedHotRetentionJob } from '@/governance/hotRetentionAdmission';
import {
  cancelObservedHotRetentionJob,
  hotRetentionCancellationAttempts,
} from '@/governance/hotRetentionCancellation';
import { claimHotRetentionJob } from '@/governance/hotRetentionJobStore';
import { submitHotRetentionStep } from '@/governance/hotRetentionJournal';
import { markHotRetentionUnresolved } from '@/governance/hotRetentionProgress';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import HotRetentionJob from '@/models/hotRetentionJob';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teamId = new mongoose.Types.ObjectId().toString();
const actorId = new mongoose.Types.ObjectId().toString();
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
  await Promise.all([
    StoragePolicy.init(),
    HotRetentionJob.init(),
    PrivilegedAudit.init(),
  ]);
});
const cleanup = () =>
  Promise.all([
    StoragePolicy.deleteMany({ teamId }),
    HotRetentionJob.deleteMany({ teamId }),
    PrivilegedAudit.deleteMany({ teamId }),
  ]);
beforeEach(async () => {
  await cleanup();
  await ensureStoragePolicy(teamId);
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});
async function interrupted(submit = true) {
  const admitted = await claimPreparedHotRetentionJob({
    teamId,
    actorId,
    role: 'owner',
    reason: 'Reviewed hot retention',
    expectedVersion: 1,
    retentionDays: 30,
    cutoffNanos: '1750000000123456789',
    authority: {
      host: 'http://127.0.0.1:8123',
      database: `clicksec_${teamId}_0123456789abcdef`,
      tables: managedHotTables.map(name => ({ name, uuid: randomUUID() })),
    },
  });
  const workerId = randomUUID();
  const claimed = (await claimHotRetentionJob(
    teamId,
    admitted.jobId,
    workerId,
  ))!;
  if (submit) {
    const step = claimed.steps[0]!;
    await submitHotRetentionStep(
      teamId,
      admitted.jobId,
      workerId,
      step.table,
      step.attemptId,
      '1750000030123456789',
    );
  }
  await markHotRetentionUnresolved(teamId, admitted.jobId, workerId);
  const job = await HotRetentionJob.findOne({ teamId, jobId: admitted.jobId })
    .select('+authority')
    .orFail();
  const actor = {
    teamId,
    actorId,
    role: 'owner',
    reason: 'Cancel the drained interrupted run',
    expectedVersion: job.version,
  };
  const observed = {
    host: job.authority.host,
    attempts: hotRetentionCancellationAttempts(job),
  };
  return { job, actor, observed };
}

it('atomically cancels an exact drained run, preserves partial progress, releases its fence and records both outcomes', async () => {
  const { job, actor, observed } = await interrupted();
  const result = await cancelObservedHotRetentionJob(
    actor,
    job.jobId,
    observed,
  );
  expect(result.status).toBe('cancelled');
  expect(result.steps[0]).toEqual({ table: 'otel_logs', state: 'submitted' });
  expect(JSON.stringify(result)).not.toMatch(
    /authority|127\.0\.0\.1|attemptId|workerId/,
  );
  const policy = await StoragePolicy.findOne({ teamId }).orFail();
  expect(policy.mutation).toBeUndefined();
  expect(policy.version).toBe(3);
  expect(
    await PrivilegedAudit.findOne({
      teamId,
      correlationId: job.correlationId,
    }).orFail(),
  ).toMatchObject({ outcome: 'failed', statusCode: 409 });
  expect(
    await PrivilegedAudit.findOne({
      teamId,
      operation: 'storage.retention.cancel',
    }).orFail(),
  ).toMatchObject({
    outcome: 'allowed',
    statusCode: 200,
    reason: actor.reason,
    parentCorrelationId: job.correlationId,
  });
});

it('admits only one competing reasoned cancellation', async () => {
  const { job, actor, observed } = await interrupted(false);
  const attempts = await Promise.allSettled(
    Array.from({ length: 8 }, () =>
      cancelObservedHotRetentionJob(actor, job.jobId, observed),
    ),
  );
  expect(attempts.filter(value => value.status === 'fulfilled')).toHaveLength(
    1,
  );
  expect(
    (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
  ).toBeUndefined();
});

it('refuses incomplete, foreign, stale or mismatched drain authority without clearing the fence', async () => {
  const { job, actor, observed } = await interrupted();
  for (const proof of [
    { ...observed, attempts: [] },
    { ...observed, host: 'http://127.0.0.1:8124' },
    {
      ...observed,
      attempts: [{ ...observed.attempts[0], tableUuid: randomUUID() }],
    },
    { ...observed, attempts: [observed.attempts[0], observed.attempts[0]] },
  ])
    await expect(
      cancelObservedHotRetentionJob(actor, job.jobId, proof),
    ).rejects.toThrow();
  await expect(
    cancelObservedHotRetentionJob(
      { ...actor, expectedVersion: actor.expectedVersion + 1 },
      job.jobId,
      observed,
    ),
  ).rejects.toThrow();
  await expect(
    cancelObservedHotRetentionJob(
      { ...actor, teamId: new mongoose.Types.ObjectId().toString() },
      job.jobId,
      observed,
    ),
  ).rejects.toThrow();
  await expect(
    cancelObservedHotRetentionJob(
      { ...actor, role: 'viewer' },
      job.jobId,
      observed,
    ),
  ).rejects.toThrow();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
});

it('reobserves every previous attempt and rolls back cancellation when the original audit is unavailable', async () => {
  const { job, actor } = await interrupted();
  await HotRetentionJob.updateOne(
    { teamId, jobId: job.jobId },
    {
      $set: {
        'steps.0.previousAttempts': [
          {
            attemptId: randomUUID(),
            validUntilNanos: '1750000010123456789',
            drainedAt: new Date(),
            expiredRows: '1',
          },
        ],
      },
    },
  );
  const current = await HotRetentionJob.findOne({ teamId, jobId: job.jobId })
    .select('+authority')
    .orFail();
  const attempts = hotRetentionCancellationAttempts(current);
  expect(attempts).toHaveLength(2);
  await expect(
    cancelObservedHotRetentionJob(actor, job.jobId, {
      host: current.authority.host,
      attempts: attempts.slice(1),
    }),
  ).rejects.toThrow();
  const originalAudit = await PrivilegedAudit.findOne({
    teamId,
    correlationId: job.correlationId,
  })
    .lean()
    .orFail();
  await PrivilegedAudit.deleteOne({ teamId, correlationId: job.correlationId });
  await expect(
    cancelObservedHotRetentionJob(actor, job.jobId, {
      host: current.authority.host,
      attempts,
    }),
  ).rejects.toThrow();
  expect(
    (await HotRetentionJob.findOne({ teamId, jobId: job.jobId }).orFail())
      .status,
  ).toBe('reconciliation-required');
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
  await PrivilegedAudit.create(originalAudit);
  expect(
    (
      await cancelObservedHotRetentionJob(actor, job.jobId, {
        host: current.authority.host,
        attempts,
      })
    ).status,
  ).toBe('cancelled');
});
