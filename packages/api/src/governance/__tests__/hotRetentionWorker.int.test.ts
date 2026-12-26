import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedHotRetentionJob } from '@/governance/hotRetentionAdmission';
import { claimHotRetentionJob } from '@/governance/hotRetentionJobStore';
import { submitHotRetentionStep } from '@/governance/hotRetentionJournal';
import {
  inspectHotRetentionAttempt,
  readHotRetentionClock,
  submitPhysicalHotRetention,
} from '@/governance/hotRetentionPhysical';
import { runHotRetentionJob } from '@/governance/hotRetentionWorker';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { inspectManagedHotProtection } from '@/governance/storageProtection';
import HotRetentionJob from '@/models/hotRetentionJob';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  createNativeClient: jest.fn(() => ({
    close: jest.fn().mockResolvedValue(undefined),
  })),
}));
jest.mock('@/governance/hotRetentionPhysical');
jest.mock('@/governance/storageProtection');
jest.mock('@/services/provisioning/resolveManagedTeamStorage');
const teamId = new mongoose.Types.ObjectId().toString();
const actorId = new mongoose.Types.ObjectId().toString();
const database = `clicksec_${teamId}_0123456789abcdef`;
const tables = managedHotTables.map(name => ({ name, uuid: randomUUID() }));
const cleanup = () =>
  Promise.all([
    StoragePolicy.deleteMany({ teamId }),
    HotRetentionJob.deleteMany({ teamId }),
    PrivilegedAudit.deleteMany({ teamId }),
  ]);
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
  jest.clearAllMocks();
  await cleanup();
  await ensureStoragePolicy(teamId);
  jest.mocked(resolveManagedTeamStorage).mockResolvedValue({
    host: 'http://127.0.0.1:8123',
    database,
    username: 'private',
    password: 'private_fixture',
  });
  jest.mocked(inspectManagedHotProtection).mockResolvedValue({
    database,
    tables,
    observedAt: new Date().toISOString(),
  });
  jest.mocked(readHotRetentionClock).mockResolvedValue({
    nowNanos: '1750000010123456789',
    cutoffNanos: '1750000000123456789',
    validUntilNanos: '1750000030123456789',
  });
  jest
    .mocked(submitPhysicalHotRetention)
    .mockRejectedValue(new Error('Injected lost acknowledgement'));
  jest.mocked(inspectHotRetentionAttempt).mockResolvedValue({
    state: 'complete',
    expiredRows: '0',
    mutationId: 'mutation_3.txt',
  });
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});
function admit() {
  return claimPreparedHotRetentionJob({
    teamId,
    actorId,
    role: 'owner',
    reason: 'Reviewed hot retention',
    expectedVersion: 1,
    retentionDays: 30,
    cutoffNanos: '1750000000123456789',
    authority: { host: 'http://127.0.0.1:8123', database, tables },
  });
}

it('retains the fence and sends nothing after the private storage host changes', async () => {
  const admitted = await admit();
  jest.mocked(resolveManagedTeamStorage).mockResolvedValue({
    host: 'http://127.0.0.1:8124',
    database,
    username: 'private',
    password: 'private_fixture',
  });
  await expect(
    runHotRetentionJob(teamId, admitted.jobId, randomUUID()),
  ).rejects.toThrow('authority changed');
  expect(submitPhysicalHotRetention).not.toHaveBeenCalled();
  expect(inspectHotRetentionAttempt).not.toHaveBeenCalled();
  const job = await HotRetentionJob.findOne({
    teamId,
    jobId: admitted.jobId,
  }).orFail();
  expect(job.status).toBe('reconciliation-required');
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    admitted.jobId,
  );
  expect(JSON.stringify(job)).not.toContain('127.0.0.1');
});

it('observes lost acknowledgements and commits all eight receipts, fence release and audit together', async () => {
  const admitted = await admit();
  await runHotRetentionJob(teamId, admitted.jobId, randomUUID());
  const job = await HotRetentionJob.findOne({
    teamId,
    jobId: admitted.jobId,
  }).orFail();
  expect(job.status).toBe('complete');
  expect(job.steps.every(step => step.state === 'complete')).toBe(true);
  expect(submitPhysicalHotRetention).toHaveBeenCalledTimes(8);
  expect(inspectHotRetentionAttempt).toHaveBeenCalledTimes(8);
  expect(
    (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
  ).toBeUndefined();
  expect(
    (
      await PrivilegedAudit.findOne({
        teamId,
        correlationId: job.correlationId,
      }).orFail()
    ).outcome,
  ).toBe('allowed');
});

it('keeps an uncertain attempt fenced and recovers a crashed submitted attempt without resubmitting it', async () => {
  const admitted = await admit();
  const previousWorker = randomUUID();
  const job = (await claimHotRetentionJob(
    teamId,
    admitted.jobId,
    previousWorker,
  ))!;
  const step = job.steps[0]!;
  await submitHotRetentionStep(
    teamId,
    job.jobId,
    previousWorker,
    step.table,
    step.attemptId,
    '1750000030123456789',
  );
  await HotRetentionJob.updateOne(
    { teamId, jobId: job.jobId },
    { $set: { workerUntil: new Date(0) } },
  );
  await runHotRetentionJob(teamId, job.jobId, randomUUID());
  expect(submitPhysicalHotRetention).toHaveBeenCalledTimes(7);
  expect(
    jest
      .mocked(submitPhysicalHotRetention)
      .mock.calls.some(([, args]) => args.attemptId === step.attemptId),
  ).toBe(false);
  expect(
    (await HotRetentionJob.findOne({ teamId, jobId: job.jobId }).orFail())
      .status,
  ).toBe('complete');
});

it('marks a genuinely uncertain receipt for operator reconciliation while retaining the original audit and fence', async () => {
  const admitted = await admit();
  jest
    .mocked(inspectHotRetentionAttempt)
    .mockResolvedValue({ state: 'unresolved' });
  await runHotRetentionJob(teamId, admitted.jobId, randomUUID());
  const job = await HotRetentionJob.findOne({
    teamId,
    jobId: admitted.jobId,
  }).orFail();
  expect(job.status).toBe('reconciliation-required');
  expect(job.steps[0]?.state).toBe('submitted');
  expect(submitPhysicalHotRetention).toHaveBeenCalledTimes(1);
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
