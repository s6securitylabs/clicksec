import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import * as physical from '@/governance/archiveExpiryPhysical';
import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
import { runArchiveExpiryJob } from '@/governance/archiveExpiryWorker';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import * as configuration from '@/lake/productionLakeReader';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import {
  type LakeExportManifestAuthority,
  LakeExportManifestModel,
} from '@/models/lakeExportManifest';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teamId = new mongoose.Types.ObjectId().toString();
const pipelineId = new mongoose.Types.ObjectId().toString();
const actorId = new mongoose.Types.ObjectId().toString();
const manifest: LakeExportManifestAuthority = {
  teamId,
  pipelineId,
  manifestId: randomUUID(),
  manifestHash: 'a'.repeat(64),
  version: 'clicksec-parquet-manifest-v2',
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 2,
  totalBytes: 8,
  writeClosed: true,
  objects: [0, 1].map(index => ({
    key: `${deriveParquetOwnerPrefix({ teamId })}/exports/worker/part-${index}.parquet`,
    versionId: `original-${index}`,
    etag: `"original-${index}"`,
    bytes: 4,
    checksum: 'd'.repeat(64),
  })),
};
const ownedConfiguration = {
  enabled: true,
  staleAfterMs: 60000,
  observationPrecisionMs: 15000,
  storageEndpoint: 'https://archive.internal',
  storageBucket: 'originals',
};
const cleanup = () =>
  Promise.all([
    ArchiveExpiryJob.deleteMany({ teamId }),
    StoragePolicy.deleteMany({ teamId }),
    LakeExportManifestModel.deleteMany({ team: teamId }),
    PrivilegedAudit.deleteMany({ teamId }),
  ]);
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
  await Promise.all([
    ArchiveExpiryJob.init(),
    StoragePolicy.init(),
    LakeExportManifestModel.init(),
    PrivilegedAudit.init(),
  ]);
});
beforeEach(async () => {
  await cleanup();
  await ensureStoragePolicy(teamId);
  await LakeExportManifestModel.create({
    ...manifest,
    team: teamId,
    pipeline: pipelineId,
  });
  jest
    .spyOn(configuration, 'productionLakeConfigurationFromEnvironment')
    .mockReturnValue(ownedConfiguration);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});
const admit = () =>
  claimPreparedArchiveExpiryJob({
    teamId,
    actorId,
    role: 'owner',
    reason: 'Expire reviewed original archive',
    expectedVersion: 1,
    manifest,
    // Controlled pre-admitted metadata, not an actual aged-storage observation.
    authority: {
      endpoint: ownedConfiguration.storageEndpoint,
      bucket: ownedConfiguration.storageBucket,
      manifestHash: manifest.manifestHash,
      retentionDays: 365,
      observedAt: '2026-10-06T10:00:00Z',
      cutoff: '2025-10-06T10:00:00Z',
      objects: manifest.objects,
    },
  });

it('journals ordered exact versions before each physical operation and completes only their receipts', async () => {
  const job = await admit();
  const calls: number[] = [];
  jest
    .spyOn(physical, 'submitExactArchiveVersionExpiry')
    .mockImplementation(async (config, authority, index) => {
      expect(config).toEqual(ownedConfiguration);
      expect(authority.objects).toEqual(manifest.objects);
      const stored = await ArchiveExpiryJob.findOne({
        teamId,
        jobId: job.jobId,
      }).orFail();
      expect(stored.steps.at(index)?.state).toBe('submitted');
      expect(
        stored.steps.slice(0, index).every(step => step.state === 'complete'),
      ).toBe(true);
      expect(
        (await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id,
      ).toBe(job.jobId);
      calls.push(index);
      return true;
    });
  await runArchiveExpiryJob(teamId, job.jobId, randomUUID());
  expect(calls).toEqual([0, 1]);
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId: job.jobId }).orFail())
      .status,
  ).toBe('complete');
  await expect(readArchiveExpiryState(manifest)).resolves.toBe('expired');
  expect(
    (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
  ).toBeUndefined();
});

it('keeps the fence and partial receipts on uncertainty, and resumes only the remaining exact pin', async () => {
  const job = await admit();
  const submit = jest
    .spyOn(physical, 'submitExactArchiveVersionExpiry')
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error('Object absence is unknown'));
  await expect(
    runArchiveExpiryJob(teamId, job.jobId, randomUUID()),
  ).rejects.toThrow('unknown');
  const stored = await ArchiveExpiryJob.findOne({ teamId, jobId: job.jobId })
    .select('+workerId')
    .orFail();
  expect(stored.status).toBe('reconciliation-required');
  expect(stored.steps.map(step => step.state)).toEqual([
    'complete',
    'submitted',
  ]);
  expect(stored.workerId).toBeUndefined();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
  // Controlled recovery transition; public reasoned reconciliation is separate.
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId: job.jobId },
    { $set: { status: 'queued' }, $inc: { version: 1 } },
  );
  submit.mockResolvedValue(true);
  await runArchiveExpiryJob(teamId, job.jobId, randomUUID());
  expect(submit.mock.calls.map(call => call.at(2))).toEqual([0, 1, 1]);
  await expect(readArchiveExpiryState(manifest)).resolves.toBe('expired');
});

it('refuses a changed storage binding and performs no physical operation after shutdown', async () => {
  const job = await admit();
  const submit = jest
    .spyOn(physical, 'submitExactArchiveVersionExpiry')
    .mockResolvedValue(true);
  const controller = new AbortController();
  controller.abort();
  await runArchiveExpiryJob(teamId, job.jobId, randomUUID(), {
    signal: controller.signal,
  });
  expect(submit).not.toHaveBeenCalled();
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId: job.jobId }).orFail())
      .status,
  ).toBe('queued');
  jest
    .spyOn(configuration, 'productionLakeConfigurationFromEnvironment')
    .mockReturnValue({
      ...ownedConfiguration,
      storageEndpoint: 'https://replacement.internal',
    });
  await expect(
    runArchiveExpiryJob(teamId, job.jobId, randomUUID()),
  ).rejects.toThrow();
  expect(submit).not.toHaveBeenCalled();
  expect((await StoragePolicy.findOne({ teamId }).orFail()).mutation?.id).toBe(
    job.jobId,
  );
});
