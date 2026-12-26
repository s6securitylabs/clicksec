import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedHotRetentionJob } from '@/governance/hotRetentionAdmission';
import {
  claimHotRetentionJob,
  completeHotRetentionJob,
} from '@/governance/hotRetentionJobStore';
import {
  createLegalHold,
  ensureStoragePolicy,
} from '@/governance/storagePolicy';
import HotRetentionJob from '@/models/hotRetentionJob';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teams = [
  new mongoose.Types.ObjectId().toString(),
  new mongoose.Types.ObjectId().toString(),
];
const teamId = teams[0]!;
const actorId = new mongoose.Types.ObjectId().toString();
const prepared = () => ({
  teamId,
  actorId,
  role: 'owner',
  reason: 'Apply reviewed hot retention',
  expectedVersion: 1,
  retentionDays: 30,
  cutoffNanos: '1750000000123456789',
  authority: {
    host: 'http://127.0.0.1:8123',
    database: `clicksec_${teamId}_0123456789abcdef`,
    tables: managedHotTables.map(name => ({ name, uuid: randomUUID() })),
  },
});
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
    StoragePolicy.deleteMany({ teamId: { $in: teams } }),
    HotRetentionJob.deleteMany({ teamId: { $in: teams } }),
    PrivilegedAudit.deleteMany({ teamId: { $in: teams } }),
  ]);
  await Promise.all(teams.map(ensureStoragePolicy));
});
afterAll(async () => {
  await Promise.all([
    StoragePolicy.deleteMany({ teamId: { $in: teams } }),
    HotRetentionJob.deleteMany({ teamId: { $in: teams } }),
    PrivilegedAudit.deleteMany({ teamId: { $in: teams } }),
  ]);
  await mongoose.disconnect();
});

it('admits one durable all-signal job from eight competing requests and hides private authority', async () => {
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, () => claimPreparedHotRetentionJob(prepared())),
  );
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
    1,
  );
  const policy = await StoragePolicy.findOne({ teamId }).orFail();
  expect(policy.version).toBe(2);
  expect(policy.mutation).toMatchObject({ action: 'expire', signal: 'all' });
  const jobs = await HotRetentionJob.find({ teamId }).lean();
  expect(jobs).toHaveLength(1);
  const job = jobs[0]!;
  expect(job).not.toHaveProperty('authority');
  expect(job.status).toBe('queued');
  expect(job.steps.map(step => step.table)).toEqual([...managedHotTables]);
  expect(job.cutoffNanos).toBe('1750000000123456789');
  expect(job.jobId).toBe(policy.mutation?.id);
  expect(
    await PrivilegedAudit.findOne({
      teamId,
      correlationId: job.correlationId,
    }).orFail(),
  ).toMatchObject({ outcome: 'pending', operation: 'storage.retention.run' });
  await expect(
    createLegalHold({
      teamId,
      actorId,
      reason: 'Preserve all signals',
      expectedVersion: 2,
    }),
  ).rejects.toThrow();
  expect(
    (await StoragePolicy.findOne({ teamId: teams[1] }).orFail()).mutation,
  ).toBeUndefined();
});

it('refuses holds, stale versions, changed policy cutoffs and incomplete table admission without jobs', async () => {
  await expect(
    claimPreparedHotRetentionJob({ ...prepared(), expectedVersion: 2 }),
  ).rejects.toThrow();
  await expect(
    claimPreparedHotRetentionJob({ ...prepared(), retentionDays: 1 }),
  ).rejects.toThrow();
  const input = prepared();
  await expect(
    claimPreparedHotRetentionJob({
      ...input,
      authority: {
        ...input.authority,
        tables: input.authority.tables.slice(1),
      },
    }),
  ).rejects.toThrow();
  await createLegalHold({
    teamId,
    actorId,
    reason: 'Retain evidence',
    expectedVersion: 1,
  });
  await expect(
    claimPreparedHotRetentionJob({ ...prepared(), expectedVersion: 2 }),
  ).rejects.toThrow();
  expect(await HotRetentionJob.countDocuments({ teamId })).toBe(0);
  expect(
    (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
  ).toBeUndefined();
});

it('refuses non-administrator jobs before writing an audit intent', async () => {
  for (const role of ['analyst', 'viewer', 'member'])
    await expect(
      claimPreparedHotRetentionJob({ ...prepared(), role }),
    ).rejects.toThrow();
  expect(await PrivilegedAudit.countDocuments({ teamId })).toBe(0);
  expect(await HotRetentionJob.countDocuments({ teamId })).toBe(0);
});

it('keeps an unfinished job fenced and commits completion with its audit in one transaction', async () => {
  const admitted = await claimPreparedHotRetentionJob(prepared());
  const workerId = randomUUID();
  const lease = { workerId, workerUntil: new Date(Date.now() + 60_000) };
  await HotRetentionJob.updateOne(
    { teamId, jobId: admitted.jobId },
    { $set: lease },
  );
  await expect(
    completeHotRetentionJob(teamId, admitted.jobId, workerId),
  ).rejects.toThrow();
  const job = await HotRetentionJob.findOne({
    teamId,
    jobId: admitted.jobId,
  }).orFail();
  const intent = await PrivilegedAudit.findOne({
    teamId,
    correlationId: job.correlationId,
  }).orFail();
  await HotRetentionJob.updateOne(
    { teamId, jobId: job.jobId },
    { $set: { 'steps.$[].state': 'complete' } },
  );
  // Simulate unavailable durable audit authority at the completion boundary.
  await PrivilegedAudit.deleteOne({ teamId, correlationId: job.correlationId });
  await expect(
    completeHotRetentionJob(teamId, job.jobId, workerId),
  ).rejects.toThrow();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
  expect(
    (await HotRetentionJob.findOne({ teamId, jobId: job.jobId }).orFail())
      .status,
  ).not.toBe('complete');
  await PrivilegedAudit.create(intent.toObject());
  await completeHotRetentionJob(teamId, job.jobId, workerId);
  expect(
    (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
  ).toBeUndefined();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).version).toBe(3);
  expect(
    (await HotRetentionJob.findOne({ teamId, jobId: job.jobId }).orFail())
      .status,
  ).toBe('complete');
  expect(
    (
      await PrivilegedAudit.findOne({
        teamId,
        correlationId: job.correlationId,
      }).orFail()
    ).outcome,
  ).toBe('allowed');
  await createLegalHold({
    teamId,
    actorId,
    reason: 'New protected cohort',
    expectedVersion: 3,
  });
});

it('does not let a foreign team or expired worker release the fence', async () => {
  const admitted = await claimPreparedHotRetentionJob(prepared());
  const workerId = randomUUID();
  await HotRetentionJob.updateOne(
    { teamId, jobId: admitted.jobId },
    {
      $set: {
        workerId,
        workerUntil: new Date(0),
        'steps.$[].state': 'complete',
      },
    },
  );
  await expect(
    completeHotRetentionJob(teams[1]!, admitted.jobId, workerId),
  ).rejects.toThrow();
  await expect(
    completeHotRetentionJob(teamId, admitted.jobId, workerId),
  ).rejects.toThrow();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    admitted.jobId,
  );
});

it('leases one worker and keeps a crashed worker fenced until an actual takeover', async () => {
  const admitted = await claimPreparedHotRetentionJob(prepared());
  const workers = Array.from({ length: 8 }, () => randomUUID());
  const claimed = await Promise.all(
    workers.map(workerId =>
      claimHotRetentionJob(teamId, admitted.jobId, workerId),
    ),
  );
  expect(claimed.filter(Boolean)).toHaveLength(1);
  const first = claimed.find(Boolean)!;
  expect(first.authority.tables).toHaveLength(8);
  expect(first.status).toBe('running');
  await HotRetentionJob.updateOne(
    { teamId, jobId: admitted.jobId },
    { $set: { workerUntil: new Date(0) } },
  );
  const recovered = await claimHotRetentionJob(
    teamId,
    admitted.jobId,
    randomUUID(),
  );
  expect(recovered?.workerId).not.toBe(first.workerId);
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    admitted.jobId,
  );
});
