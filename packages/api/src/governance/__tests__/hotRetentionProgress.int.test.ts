import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedHotRetentionJob } from '@/governance/hotRetentionAdmission';
import { claimHotRetentionJob } from '@/governance/hotRetentionJobStore';
import { submitHotRetentionStep } from '@/governance/hotRetentionJournal';
import {
  markHotRetentionUnresolved,
  recordHotRetentionStep,
  requeueObservedHotRetentionJob,
} from '@/governance/hotRetentionProgress';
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
const until = '1750000030123456789';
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
async function submitted(submit = true) {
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
  const job = (await claimHotRetentionJob(teamId, admitted.jobId, workerId))!;
  const step = job.steps[0]!;
  if (submit)
    await submitHotRetentionStep(
      teamId,
      job.jobId,
      workerId,
      step.table,
      step.attemptId,
      until,
    );
  return job;
}

it('records only the owned submitted attempt and retains the all-signal policy fence', async () => {
  const job = await submitted();
  const step = job.steps[0]!;
  const receipt = {
    state: 'complete',
    expiredRows: '0',
    mutationId: 'mutation_3.txt',
  };
  await expect(
    recordHotRetentionStep(
      teamId,
      job.jobId,
      randomUUID(),
      step.attemptId,
      receipt,
    ),
  ).rejects.toThrow();
  await expect(
    recordHotRetentionStep(
      teamId,
      job.jobId,
      job.workerId!,
      randomUUID(),
      receipt,
    ),
  ).rejects.toThrow();
  await recordHotRetentionStep(
    teamId,
    job.jobId,
    job.workerId!,
    step.attemptId,
    receipt,
  );
  expect(
    (await HotRetentionJob.findOne({ teamId, jobId: job.jobId }).orFail())
      .steps[0],
  ).toMatchObject({ state: 'complete', mutationId: 'mutation_3.txt' });
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
  expect(
    (
      await PrivilegedAudit.findOne({
        teamId,
        correlationId: job.correlationId,
      }).orFail()
    ).outcome,
  ).toBe('pending');
});

it('resumes a failed preflight without changing an attempt that was never submitted', async () => {
  const job = await submitted(false);
  await markHotRetentionUnresolved(teamId, job.jobId, job.workerId!);
  const current = await HotRetentionJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  await requeueObservedHotRetentionJob(
    {
      teamId,
      actorId,
      role: 'owner',
      reason: 'Storage prerequisites restored and reviewed',
      expectedVersion: current.version,
    },
    job.jobId,
    undefined,
  );
  const resumed = await HotRetentionJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  expect(resumed.status).toBe('queued');
  expect(resumed.steps.map(step => step.attemptId)).toEqual(
    job.steps.map(step => step.attemptId),
  );
  expect(resumed.steps.every(step => step.state === 'planned')).toBe(true);
});

it('keeps uncertain attempts fenced and only replans after a reasoned, drained receipt with CAS', async () => {
  const job = await submitted();
  const step = job.steps[0]!;
  await markHotRetentionUnresolved(teamId, job.jobId, job.workerId!);
  const current = await HotRetentionJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  const actor = {
    teamId,
    actorId,
    role: 'owner',
    reason: 'Reviewed expired request and remaining rows',
    expectedVersion: current.version,
  };
  await expect(
    requeueObservedHotRetentionJob(actor, job.jobId, { state: 'unresolved' }),
  ).rejects.toThrow();
  await expect(
    requeueObservedHotRetentionJob({ ...actor, role: 'viewer' }, job.jobId, {
      state: 'drained',
      expiredRows: '1',
    }),
  ).rejects.toThrow();
  await expect(
    requeueObservedHotRetentionJob(
      { ...actor, teamId: new mongoose.Types.ObjectId().toString() },
      job.jobId,
      { state: 'drained', expiredRows: '1' },
    ),
  ).rejects.toThrow();
  await requeueObservedHotRetentionJob(actor, job.jobId, {
    state: 'drained',
    expiredRows: '1',
  });
  const resumed = await HotRetentionJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  expect(resumed.status).toBe('queued');
  expect(resumed.steps[0]).toMatchObject({
    state: 'planned',
    previousAttempts: [
      { attemptId: step.attemptId, validUntilNanos: until, expiredRows: '1' },
    ],
  });
  expect(resumed.steps[0]?.attemptId).not.toBe(step.attemptId);
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
  await expect(
    requeueObservedHotRetentionJob(actor, job.jobId, {
      state: 'drained',
      expiredRows: '1',
    }),
  ).rejects.toThrow();
  expect(
    await PrivilegedAudit.countDocuments({
      teamId,
      operation: 'storage.retention.reconcile',
      outcome: 'allowed',
    }),
  ).toBe(1);
});

it('requeues failed finalization from all eight recorded receipts without inventing another physical attempt', async () => {
  const job = await submitted();
  for (const [index, step] of job.steps.entries()) {
    if (index > 0)
      await submitHotRetentionStep(
        teamId,
        job.jobId,
        job.workerId!,
        step.table,
        step.attemptId,
        until,
      );
    await recordHotRetentionStep(
      teamId,
      job.jobId,
      job.workerId!,
      step.attemptId,
      {
        state: 'complete',
        expiredRows: '0',
        mutationId: `mutation_${index}.txt`,
      },
    );
  }
  await markHotRetentionUnresolved(teamId, job.jobId, job.workerId!);
  const current = await HotRetentionJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  await requeueObservedHotRetentionJob(
    {
      teamId,
      actorId,
      role: 'owner',
      reason: 'Retry audited completion after storage recovery',
      expectedVersion: current.version,
    },
    job.jobId,
    undefined,
  );
  const resumed = await HotRetentionJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  expect(resumed.status).toBe('queued');
  expect(resumed.steps.every(step => step.state === 'complete')).toBe(true);
  expect(resumed.steps.map(step => step.attemptId)).toEqual(
    job.steps.map(step => step.attemptId),
  );
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
});
