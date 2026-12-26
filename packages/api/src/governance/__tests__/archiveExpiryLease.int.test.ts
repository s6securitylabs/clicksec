import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import {
  claimArchiveExpiryJob,
  journalArchiveExpiryStep,
  recordArchiveExpiryStep,
} from '@/governance/archiveExpiryJobStore';
import { markArchiveExpiryUnresolved } from '@/governance/archiveExpiryRecovery';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const teamId = new mongoose.Types.ObjectId().toString();
const pipelineId = new mongoose.Types.ObjectId().toString();
const actorId = new mongoose.Types.ObjectId().toString();
const workerId = randomUUID();
const objects = [
  {
    key: `${deriveParquetOwnerPrefix({ teamId })}/exports/lease/original.parquet`,
    versionId: 'original',
    etag: '"original"',
    bytes: 4,
    checksum: 'd'.repeat(64),
  },
];
const manifest = {
  teamId,
  pipelineId,
  manifestId: randomUUID(),
  version: 'clicksec-parquet-manifest-v2',
  manifestHash: 'a'.repeat(64),
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 1,
  totalBytes: 4,
  writeClosed: true,
  objects,
};
let jobId = '';
const cleanup = () =>
  Promise.all([
    ArchiveExpiryJob.deleteMany({ teamId }),
    LakeExportManifestModel.deleteMany({ team: teamId }),
    StoragePolicy.deleteMany({ teamId }),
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
    LakeExportManifestModel.init(),
    StoragePolicy.init(),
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
  jobId = (
    await claimPreparedArchiveExpiryJob({
      teamId,
      actorId,
      role: 'owner',
      expectedVersion: 1,
      reason: 'Review original expiry lease ownership',
      manifest,
      authority: {
        endpoint: 'https://archive.internal',
        bucket: 'originals',
        retentionDays: 365,
        manifestHash: manifest.manifestHash,
        objects,
        observedAt: '2026-10-06T10:00:00Z',
        cutoff: '2025-10-06T10:00:00Z',
      },
    })
  ).jobId;
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});

it('issues a private unique token for each claim even when a worker name is reused', async () => {
  const first = await claimArchiveExpiryJob(teamId, jobId, workerId);
  expect(first?.leaseToken).toMatch(/^[a-f0-9-]{36}$/);
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).toObject(),
  ).not.toHaveProperty('leaseToken');
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId },
    { $set: { workerUntil: new Date(0) } },
  );
  const second = await claimArchiveExpiryJob(teamId, jobId, workerId);
  expect(second?.leaseToken).toMatch(/^[a-f0-9-]{36}$/);
  expect(second?.leaseToken).not.toBe(first?.leaseToken);
});

it('refuses a stale receipt after same-name takeover and preserves its submitted original pin', async () => {
  const first = await claimArchiveExpiryJob(teamId, jobId, workerId);
  if (!first) throw new Error('First claim unavailable');
  await journalArchiveExpiryStep(teamId, jobId, workerId, 0, first.leaseToken);
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId },
    { $set: { workerUntil: new Date(0) } },
  );
  const second = await claimArchiveExpiryJob(teamId, jobId, workerId);
  if (!second) throw new Error('Second claim unavailable');
  await expect(
    recordArchiveExpiryStep(teamId, jobId, workerId, 0, first.leaseToken),
  ).rejects.toThrow();
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).steps[0]
      ?.state,
  ).toBe('submitted');
  await recordArchiveExpiryStep(teamId, jobId, workerId, 0, second.leaseToken);
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).steps[0]
      ?.state,
  ).toBe('complete');
});

it('does not let a stale worker move the current claim into reconciliation', async () => {
  const first = await claimArchiveExpiryJob(teamId, jobId, workerId);
  if (!first) throw new Error('First claim unavailable');
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId },
    { $set: { workerUntil: new Date(0) } },
  );
  const second = await claimArchiveExpiryJob(teamId, jobId, workerId);
  if (!second) throw new Error('Second claim unavailable');
  await expect(
    markArchiveExpiryUnresolved(teamId, jobId, workerId, first.leaseToken),
  ).rejects.toThrow();
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).status,
  ).toBe('running');
  await markArchiveExpiryUnresolved(teamId, jobId, workerId, second.leaseToken);
  expect(
    (await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail()).status,
  ).toBe('reconciliation-required');
});
