import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import { fenceArchivePublication } from '@/governance/archivePublication';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { persistClosedExportManifest } from '@/lake/exportManifestStore';
import { createParquetManifest } from '@/lake/parquetManifest';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import PrivilegedAudit from '@/models/privilegedAudit';
import StoragePolicy from '@/models/storagePolicy';
import {
  GOVERNANCE_DATABASE,
  requireScratchMongoUri,
} from '@/testSupport/scratchDatabases';

const owner = {
  teamId: new mongoose.Types.ObjectId().toString(),
  pipelineId: new mongoose.Types.ObjectId().toString(),
  commandId: 'archive-publication-proof',
};
const actorId = new mongoose.Types.ObjectId().toString();
const manifestId = randomUUID();
const manifest = () =>
  createParquetManifest({
    owner,
    cohort: {
      cohortId: 'a'.repeat(64),
      tableUuid: randomUUID(),
      creationDigest: 'b'.repeat(64),
      eventIdsHash: 'c'.repeat(64),
      contentHash: 'd'.repeat(64),
      rowCount: 1,
      writeClosed: true,
    },
    sourceRange: { start: '2020-01-01T00:00:00Z', end: '2020-01-02T00:00:00Z' },
    schemaHash: 'e'.repeat(64),
    totalBytes: 4,
    objects: [
      {
        key: 'part.parquet',
        versionId: 'original',
        etag: '"original"',
        checksum: 'f'.repeat(64),
        bytes: 4,
        complete: true,
        readable: true,
      },
    ],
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
    StoragePolicy.deleteMany({ teamId: owner.teamId }),
    ArchiveExpiryJob.deleteMany({ teamId: owner.teamId }),
    PrivilegedAudit.deleteMany({ teamId: owner.teamId }),
    LakeExportManifestModel.deleteMany({ team: owner.teamId }),
  ]);
beforeEach(async () => {
  await cleanup();
  await ensureStoragePolicy(owner.teamId);
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});

it('requires a real transaction, serializes a publication and keeps its nonce private', async () => {
  const session = await mongoose.startSession();
  try {
    await expect(
      fenceArchivePublication(owner.teamId, session),
    ).rejects.toThrow();
    await session.withTransaction(
      async () => {
        await fenceArchivePublication(owner.teamId, session);
        await LakeExportManifestModel.create(
          [
            {
              team: owner.teamId,
              pipeline: owner.pipelineId,
              manifestId,
              version: 'clicksec-parquet-manifest-v2',
              manifestHash: 'a'.repeat(64),
              identityVersion: 'clicksec.event-id.v1',
              identityHash: 'b'.repeat(64),
              schemaHash: 'c'.repeat(64),
              rowCount: 1,
              totalBytes: 4,
              writeClosed: true,
              objects: manifest().objects,
            },
          ],
          { session },
        );
      },
      { writeConcern: { w: 'majority' } },
    );
    const policy = await StoragePolicy.findOne({
      teamId: owner.teamId,
    }).orFail();
    expect(policy.version).toBe(1);
    expect(policy.toObject()).not.toHaveProperty('archivePublicationNonce');
    expect(
      (
        await StoragePolicy.findOne({ teamId: owner.teamId })
          .select('+archivePublicationNonce')
          .orFail()
      ).archivePublicationNonce,
    ).toMatch(/^[a-f0-9-]{36}$/);
  } finally {
    await session.endSession();
  }
});

it('refuses publication throughout an expiry fence and never resurrects an expired pin after release', async () => {
  const input = { owner, manifestId, manifest: manifest() };
  const stored = await persistClosedExportManifest(input);
  const expiry = await claimPreparedArchiveExpiryJob({
    teamId: owner.teamId,
    actorId,
    role: 'owner',
    expectedVersion: 1,
    reason: 'Expire reviewed original',
    manifest: stored,
    authority: {
      endpoint: 'https://archive.internal',
      bucket: 'originals',
      manifestHash: stored.manifestHash,
      retentionDays: 365,
      observedAt: '2026-10-06T10:00:00Z',
      cutoff: '2025-10-06T10:00:00Z',
      objects: stored.objects,
    },
  });
  await expect(persistClosedExportManifest(input)).rejects.toThrow();
  await expect(
    persistClosedExportManifest({ ...input, manifestId: randomUUID() }),
  ).rejects.toThrow();
  // Controlled terminal metadata represents the permanent pin restriction;
  // physical receipts and release atomicity have separate job-store tests.
  await ArchiveExpiryJob.updateOne(
    { teamId: owner.teamId, jobId: expiry.jobId },
    {
      $set: {
        status: 'complete',
        completedAt: new Date(),
        'steps.$[].state': 'complete',
      },
    },
  );
  await StoragePolicy.updateOne(
    { teamId: owner.teamId },
    { $unset: { mutation: 1 } },
  );
  await expect(
    persistClosedExportManifest({ ...input, manifestId: randomUUID() }),
  ).rejects.toThrow();
  expect(
    await LakeExportManifestModel.countDocuments({ team: owner.teamId }),
  ).toBe(1);
});

it('allows additive publication under a hold, but refuses any destructive in-flight policy', async () => {
  await StoragePolicy.updateOne(
    { teamId: owner.teamId },
    {
      $set: {
        holds: [
          {
            id: randomUUID(),
            reason: 'Protect original evidence',
            createdBy: actorId,
            createdAt: new Date(),
          },
        ],
      },
    },
  );
  await expect(
    persistClosedExportManifest({ owner, manifestId, manifest: manifest() }),
  ).resolves.toMatchObject({ manifestId });
  await StoragePolicy.updateOne(
    { teamId: owner.teamId },
    {
      $set: {
        mutation: {
          id: randomUUID(),
          action: 'expire',
          signal: 'all',
          actorId,
          startedAt: new Date(),
        },
      },
    },
  );
  await expect(
    persistClosedExportManifest({
      owner,
      manifestId: randomUUID(),
      manifest: manifest(),
    }),
  ).rejects.toThrow();
});
