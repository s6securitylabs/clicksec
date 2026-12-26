import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedHotRetentionJob } from '@/governance/hotRetentionAdmission';
import { claimHotRetentionJob } from '@/governance/hotRetentionJobStore';
import { submitHotRetentionStep } from '@/governance/hotRetentionJournal';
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
beforeEach(async () => {
  await Promise.all([
    StoragePolicy.deleteMany({ teamId }),
    HotRetentionJob.deleteMany({ teamId }),
    PrivilegedAudit.deleteMany({ teamId }),
  ]);
  await ensureStoragePolicy(teamId);
});
afterAll(async () => {
  await Promise.all([
    StoragePolicy.deleteMany({ teamId }),
    HotRetentionJob.deleteMany({ teamId }),
    PrivilegedAudit.deleteMany({ teamId }),
  ]);
  await mongoose.disconnect();
});
async function leased() {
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
  return (await claimHotRetentionJob(teamId, admitted.jobId, workerId))!;
}

it('pins one intent before submission and refuses a second or reordered attempt', async () => {
  const job = await leased();
  const step = job.steps[0]!;
  await submitHotRetentionStep(
    teamId,
    job.jobId,
    job.workerId!,
    step.table,
    step.attemptId,
    until,
  );
  const persisted = await HotRetentionJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  expect(persisted.steps[0]).toMatchObject({
    state: 'submitted',
    validUntilNanos: until,
    attemptId: step.attemptId,
  });
  await expect(
    submitHotRetentionStep(
      teamId,
      job.jobId,
      job.workerId!,
      step.table,
      step.attemptId,
      until,
    ),
  ).rejects.toThrow();
  await expect(
    submitHotRetentionStep(
      teamId,
      job.jobId,
      job.workerId!,
      'otel_traces',
      job.steps[1]!.attemptId,
      until,
    ),
  ).rejects.toThrow();
});

it('refuses absent audit authority and expired or foreign workers before submission', async () => {
  const job = await leased();
  const step = job.steps[0]!;
  await expect(
    submitHotRetentionStep(
      new mongoose.Types.ObjectId().toString(),
      job.jobId,
      job.workerId!,
      step.table,
      step.attemptId,
      until,
    ),
  ).rejects.toThrow();
  await PrivilegedAudit.deleteOne({ teamId, correlationId: job.correlationId });
  await expect(
    submitHotRetentionStep(
      teamId,
      job.jobId,
      job.workerId!,
      step.table,
      step.attemptId,
      until,
    ),
  ).rejects.toThrow();
  expect(
    (await HotRetentionJob.findOne({ teamId, jobId: job.jobId }).orFail())
      .steps[0]?.state,
  ).toBe('planned');
  await HotRetentionJob.updateOne(
    { teamId, jobId: job.jobId },
    { $set: { workerUntil: new Date(0) } },
  );
  await expect(
    submitHotRetentionStep(
      teamId,
      job.jobId,
      job.workerId!,
      step.table,
      step.attemptId,
      until,
    ),
  ).rejects.toThrow();
});
