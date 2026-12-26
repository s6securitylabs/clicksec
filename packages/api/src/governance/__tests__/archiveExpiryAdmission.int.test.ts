import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import {
  createLegalHold,
  ensureStoragePolicy,
} from '@/governance/storagePolicy';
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
const foreignTeam = new mongoose.Types.ObjectId().toString();
const pipelineId = new mongoose.Types.ObjectId().toString();
const actorId = new mongoose.Types.ObjectId().toString();
const manifestId = randomUUID();
const objects = [
  {
    key: `${deriveParquetOwnerPrefix({ teamId })}/exports/expiry/part.parquet`,
    versionId: 'original-version',
    etag: '"original"',
    bytes: 4,
    checksum: 'e'.repeat(64),
  },
];
const manifest = () => ({
  teamId,
  pipelineId,
  manifestId,
  manifestHash: 'a'.repeat(64),
  version: 'clicksec-parquet-manifest-v2',
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 1,
  totalBytes: 4,
  writeClosed: true,
  signal: 'logs',
  table: 'otel_logs',
  objects,
});
const prepared = () => ({
  teamId,
  actorId,
  role: 'owner',
  reason: 'Expire reviewed original archive',
  expectedVersion: 1,
  manifest: manifest(),
  authority: {
    endpoint: 'https://archive.internal',
    bucket: 'originals',
    manifestHash: manifest().manifestHash,
    retentionDays: 365,
    observedAt: '2026-10-06T10:00:00Z',
    cutoff: '2025-10-06T10:00:00Z',
    objects,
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
    ArchiveExpiryJob.init(),
    LakeExportManifestModel.init(),
    PrivilegedAudit.init(),
  ]);
});
const cleanup = () =>
  Promise.all([
    StoragePolicy.deleteMany({ teamId: { $in: [teamId, foreignTeam] } }),
    ArchiveExpiryJob.deleteMany({ teamId: { $in: [teamId, foreignTeam] } }),
    PrivilegedAudit.deleteMany({ teamId: { $in: [teamId, foreignTeam] } }),
    LakeExportManifestModel.deleteMany({
      team: { $in: [teamId, foreignTeam] },
    }),
  ]);
beforeEach(async () => {
  await cleanup();
  await Promise.all([
    ensureStoragePolicy(teamId),
    ensureStoragePolicy(foreignTeam),
  ]);
  await LakeExportManifestModel.create({
    ...manifest(),
    team: teamId,
    pipeline: pipelineId,
  });
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});

it('admits only one durable original-version expiry, links the audit and hides private pins', async () => {
  const parentCorrelationId = randomUUID();
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, () =>
      claimPreparedArchiveExpiryJob({
        ...prepared(),
        parentCorrelationId,
      }),
    ),
  );
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
    1,
  );
  const job = await ArchiveExpiryJob.findOne({ teamId }).orFail();
  expect(job.status).toBe('queued');
  expect(job.steps).toMatchObject([{ index: 0, state: 'planned' }]);
  expect(job.toObject()).not.toHaveProperty('authority');
  const policy = await StoragePolicy.findOne({ teamId }).orFail();
  expect(policy.version).toBe(2);
  expect(policy.mutation).toMatchObject({
    id: job.jobId,
    signal: 'all',
    action: 'expire',
  });
  expect(
    await PrivilegedAudit.findOne({
      teamId,
      correlationId: job.correlationId,
    }).orFail(),
  ).toMatchObject({
    outcome: 'pending',
    operation: 'storage.archive.expire',
    parentCorrelationId,
  });
  expect(
    (await StoragePolicy.findOne({ teamId: foreignTeam }).orFail()).mutation,
  ).toBeUndefined();
});

it('refuses non-administrators, stale policy, changed ages and legal holds', async () => {
  for (const role of ['viewer', 'analyst', 'member'])
    await expect(
      claimPreparedArchiveExpiryJob({ ...prepared(), role }),
    ).rejects.toThrow();
  expect(await PrivilegedAudit.countDocuments({ teamId })).toBe(0);
  await expect(
    claimPreparedArchiveExpiryJob({ ...prepared(), expectedVersion: 2 }),
  ).rejects.toThrow();
  await expect(
    claimPreparedArchiveExpiryJob({
      ...prepared(),
      authority: {
        ...prepared().authority,
        retentionDays: 30,
      },
    }),
  ).rejects.toThrow();
  await createLegalHold({
    teamId,
    actorId,
    reason: 'Preserve archive original',
    expectedVersion: 1,
  });
  await expect(
    claimPreparedArchiveExpiryJob({ ...prepared(), expectedVersion: 2 }),
  ).rejects.toThrow();
  expect(await ArchiveExpiryJob.countDocuments({ teamId })).toBe(0);
  expect(
    (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
  ).toBeUndefined();
});

it('refuses missing, changed, shared, foreign or unpinned manifest authority before effects', async () => {
  for (const changed of [
    { manifestHash: 'f'.repeat(64) },
    { version: 'clicksec-parquet-manifest-v1' },
    { objects: [{ ...objects[0], etag: 'changed' }] },
  ]) {
    await LakeExportManifestModel.deleteMany({ team: teamId });
    await LakeExportManifestModel.create({
      ...manifest(),
      ...changed,
      team: teamId,
      pipeline: pipelineId,
    });
    await expect(claimPreparedArchiveExpiryJob(prepared())).rejects.toThrow();
  }
  await LakeExportManifestModel.deleteMany({ team: teamId });
  await expect(claimPreparedArchiveExpiryJob(prepared())).rejects.toThrow();
  await LakeExportManifestModel.create({
    ...manifest(),
    team: teamId,
    pipeline: pipelineId,
  });
  await LakeExportManifestModel.create({
    ...manifest(),
    manifestId: randomUUID(),
    team: teamId,
    pipeline: pipelineId,
  });
  await expect(claimPreparedArchiveExpiryJob(prepared())).rejects.toThrow();
  await expect(
    claimPreparedArchiveExpiryJob({ ...prepared(), teamId: foreignTeam }),
  ).rejects.toThrow();
  expect(await ArchiveExpiryJob.countDocuments({ teamId })).toBe(0);
  expect(
    (await StoragePolicy.findOne({ teamId }).orFail()).mutation,
  ).toBeUndefined();
});
