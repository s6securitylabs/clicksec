import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import {
  preparedReplayArchiveExpiry,
  prepareReplayMetadata,
  replayTeamId,
} from '@/governance/__tests__/storageReplayFixture';
import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import * as physical from '@/governance/archiveExpiryPhysical';
import { startArchiveExpiryWorker } from '@/governance/archiveExpiryRuntime';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import * as configuration from '@/lake/productionLakeReader';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import Pipeline from '@/models/pipeline';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

jest.retryTimes(0);
let stop: (() => Promise<void>) | undefined;
async function cleanup() {
  await Promise.all([
    ArchiveExpiryJob.deleteMany({ teamId: replayTeamId }),
    LakeExportManifestModel.deleteMany({ team: replayTeamId }),
    Pipeline.deleteMany({ team: replayTeamId }),
    PrivilegedAudit.deleteMany({ teamId: replayTeamId }),
    StoragePolicy.deleteMany({ teamId: replayTeamId }),
  ]);
}
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
  await Promise.all([
    ArchiveExpiryJob.init(),
    LakeExportManifestModel.init(),
    PrivilegedAudit.init(),
    StoragePolicy.init(),
  ]);
});
beforeEach(async () => {
  await cleanup();
  await ensureStoragePolicy(replayTeamId);
  await prepareReplayMetadata();
  jest
    .spyOn(configuration, 'productionLakeConfigurationFromEnvironment')
    .mockReturnValue({
      enabled: true,
      storageEndpoint: 'https://archive.internal',
      storageBucket: 'originals',
      storageAccessKey: 'fixture-access',
      storageSecretKey: 'fixture-secret',
      staleAfterMs: 60000,
      observationPrecisionMs: 1000,
    });
  jest
    .spyOn(physical, 'submitExactArchiveVersionExpiry')
    .mockResolvedValue(true);
});
afterEach(async () => {
  await stop?.();
  stop = undefined;
  jest.restoreAllMocks();
  await cleanup();
});
afterAll(async () => {
  await mongoose.disconnect();
});
async function waitUntilComplete(jobId: string) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const job = await ArchiveExpiryJob.findOne({
      teamId: replayTeamId,
      jobId,
    }).orFail();
    if (job.status === 'complete') return job;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Normal expiry worker did not reconcile its durable job');
}
it('automatically leases a persisted queue job and completes its audited fence', async () => {
  const job = await claimPreparedArchiveExpiryJob(
    preparedReplayArchiveExpiry(),
  );
  stop = startArchiveExpiryWorker();
  const completed = await waitUntilComplete(job.jobId);
  expect(completed.steps).toMatchObject([{ index: 0, state: 'complete' }]);
  expect(
    (await StoragePolicy.findOne({ teamId: replayTeamId }).orFail()).mutation,
  ).toBeUndefined();
  expect(
    await PrivilegedAudit.findOne({
      correlationId: completed.correlationId,
    }).orFail(),
  ).toMatchObject({ outcome: 'allowed', statusCode: 200 });
  expect(physical.submitExactArchiveVersionExpiry).toHaveBeenCalledTimes(1);
});
it('takes over an expired persisted lease without forgetting the original fence', async () => {
  const job = await claimPreparedArchiveExpiryJob(
    preparedReplayArchiveExpiry(),
  );
  await ArchiveExpiryJob.updateOne(
    { teamId: replayTeamId, jobId: job.jobId },
    {
      $set: {
        status: 'running',
        workerId: randomUUID(),
        leaseToken: randomUUID(),
        workerUntil: new Date(Date.now() - 1000),
      },
    },
  );
  stop = startArchiveExpiryWorker();
  expect((await waitUntilComplete(job.jobId)).status).toBe('complete');
  expect(physical.submitExactArchiveVersionExpiry).toHaveBeenCalledTimes(1);
});
it('does not dispatch durable deletion while archive storage is disabled', async () => {
  const job = await claimPreparedArchiveExpiryJob(
    preparedReplayArchiveExpiry(),
  );
  jest
    .mocked(configuration.productionLakeConfigurationFromEnvironment)
    .mockReturnValue({
      enabled: false,
      staleAfterMs: 60000,
      observationPrecisionMs: 1000,
    });
  stop = startArchiveExpiryWorker();
  await stop();
  stop = undefined;
  expect(
    (await ArchiveExpiryJob.findOne({ jobId: job.jobId }).orFail()).status,
  ).toBe('queued');
  expect(
    (await StoragePolicy.findOne({ teamId: replayTeamId }).orFail()).mutation
      ?.id,
  ).toBe(job.jobId);
  expect(physical.submitExactArchiveVersionExpiry).not.toHaveBeenCalled();
});
