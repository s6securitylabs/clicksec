import { randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';

import { claimPreparedHotRetentionJob } from '@/governance/hotRetentionAdmission';
import { cancelTeamHotRetentionJob } from '@/governance/hotRetentionCancellationApi';
import { observeHotRetentionDrain } from '@/governance/hotRetentionDrain';
import type { HotRetentionActor } from '@/governance/hotRetentionJobs';
import { claimHotRetentionJob } from '@/governance/hotRetentionJobStore';
import { submitHotRetentionStep } from '@/governance/hotRetentionJournal';
import { markHotRetentionUnresolved } from '@/governance/hotRetentionProgress';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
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
jest.mock('@/governance/hotRetentionDrain');
jest.mock('@/services/provisioning/resolveManagedTeamStorage');
const teamId = new mongoose.Types.ObjectId().toString();
const actor: HotRetentionActor = {
  teamId,
  actorId: new mongoose.Types.ObjectId().toString(),
  role: 'owner',
};
const host = 'http://127.0.0.1:8123';
const database = `clicksec_${teamId}_0123456789abcdef`;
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
  jest.clearAllMocks();
  await cleanup();
  await ensureStoragePolicy(teamId);
  jest.mocked(resolveManagedTeamStorage).mockResolvedValue({
    host,
    database,
    username: 'private',
    password: 'private_test',
  });
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});
async function interrupted() {
  const admitted = await claimPreparedHotRetentionJob({
    ...actor,
    reason: 'Reviewed retention',
    expectedVersion: 1,
    retentionDays: 30,
    cutoffNanos: '1750000000123456789',
    authority: {
      host,
      database,
      tables: managedHotTables.map(name => ({ name, uuid: randomUUID() })),
    },
  });
  const workerId = randomUUID();
  const job = (await claimHotRetentionJob(teamId, admitted.jobId, workerId))!;
  const step = job.steps[0]!;
  await submitHotRetentionStep(
    teamId,
    job.jobId,
    workerId,
    step.table,
    step.attemptId,
    '1750000030123456789',
  );
  await markHotRetentionUnresolved(teamId, job.jobId, workerId);
  const current = await HotRetentionJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  return {
    job: current,
    body: {
      expectedVersion: current.version,
      reason: 'Cancel after the original request drains',
    },
  };
}
it('denies a viewer and caller physical authority before opening a private client', async () => {
  await expect(
    cancelTeamHotRetentionJob({ ...actor, role: 'viewer' }, randomUUID(), {
      expectedVersion: 1,
      reason: 'Reviewed cancellation',
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    cancelTeamHotRetentionJob(actor, randomUUID(), {
      expectedVersion: 1,
      reason: 'Reviewed cancellation',
      host,
    }),
  ).rejects.toThrow();
  expect(createNativeClient).not.toHaveBeenCalled();
});
it('refuses a changed endpoint and never inspects or releases the old fence', async () => {
  const { job, body } = await interrupted();
  jest.mocked(resolveManagedTeamStorage).mockResolvedValue({
    host: 'http://127.0.0.1:8124',
    database,
    username: 'private',
    password: 'private_test',
  });
  await expect(
    cancelTeamHotRetentionJob(actor, job.jobId, body),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(createNativeClient).not.toHaveBeenCalled();
  expect(observeHotRetentionDrain).not.toHaveBeenCalled();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
});
it('keeps uncertain mutations fenced and closes the physical client', async () => {
  const { job, body } = await interrupted();
  jest.mocked(observeHotRetentionDrain).mockResolvedValue(false);
  await expect(
    cancelTeamHotRetentionJob(actor, job.jobId, body),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(
    jest.mocked(createNativeClient).mock.results[0]!.value.close,
  ).toHaveBeenCalledTimes(1);
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
});
it('cancels only after the server observes the exact private attempt', async () => {
  const { job, body } = await interrupted();
  jest.mocked(observeHotRetentionDrain).mockResolvedValue(true);
  expect((await cancelTeamHotRetentionJob(actor, job.jobId, body)).status).toBe(
    'cancelled',
  );
  expect(observeHotRetentionDrain).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      database,
      table: 'otel_logs',
      attemptId: job.steps[0]!.attemptId,
      jobId: job.jobId,
    }),
    expect.any(AbortSignal),
  );
  expect(
    jest.mocked(createNativeClient).mock.results[0]!.value.close,
  ).toHaveBeenCalledTimes(1);
});
