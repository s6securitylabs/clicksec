import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import * as preparation from '@/governance/archiveExpiryAuthority';
import {
  reconcileTeamArchiveExpiryJob,
  startTeamArchiveExpiry,
} from '@/governance/archiveExpiryJobs';
import * as physical from '@/governance/archiveExpiryPhysical';
import { runArchiveExpiryJob } from '@/governance/archiveExpiryWorker';
import type { HotRetentionActor } from '@/governance/hotRetentionJobs';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import * as safety from '@/lake/archiveBucketSafety';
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

const actor: HotRetentionActor = {
  teamId: new mongoose.Types.ObjectId().toString(),
  actorId: new mongoose.Types.ObjectId().toString(),
  role: 'owner',
};
const pipelineId = new mongoose.Types.ObjectId().toString();
const manifest: LakeExportManifestAuthority = {
  teamId: actor.teamId,
  pipelineId,
  manifestId: randomUUID(),
  manifestHash: 'a'.repeat(64),
  version: 'clicksec-parquet-manifest-v2',
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 1,
  totalBytes: 4,
  writeClosed: true,
  objects: [
    {
      key: `${deriveParquetOwnerPrefix(actor)}/exports/jobs/original.parquet`,
      versionId: 'original',
      etag: '"original"',
      bytes: 4,
      checksum: 'd'.repeat(64),
    },
  ],
};
const ownedConfiguration = {
  enabled: true,
  staleAfterMs: 60000,
  observationPrecisionMs: 15000,
  storageEndpoint: 'https://archive.internal',
  storageBucket: 'originals',
};
const body = {
  pipelineId,
  manifestId: manifest.manifestId,
  expectedVersion: 1,
  reason: 'Expire the reviewed original archive',
};
const cleanup = () =>
  Promise.all([
    ArchiveExpiryJob.deleteMany({ teamId: actor.teamId }),
    StoragePolicy.deleteMany({ teamId: actor.teamId }),
    LakeExportManifestModel.deleteMany({ team: actor.teamId }),
    PrivilegedAudit.deleteMany({ teamId: actor.teamId }),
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
  await ensureStoragePolicy(actor.teamId);
  await LakeExportManifestModel.create({
    ...manifest,
    team: actor.teamId,
    pipeline: pipelineId,
  });
  jest
    .spyOn(configuration, 'productionLakeConfigurationFromEnvironment')
    .mockReturnValue(ownedConfiguration);
  jest
    .spyOn(safety, 'inspectArchiveBucketSafety')
    .mockResolvedValue({ versioning: 'enabled', automaticExpiry: 'none' });
  jest.spyOn(preparation, 'prepareOriginalArchiveExpiry').mockResolvedValue({
    endpoint: ownedConfiguration.storageEndpoint,
    bucket: ownedConfiguration.storageBucket,
    manifestHash: manifest.manifestHash,
    retentionDays: 365,
    observedAt: '2026-10-06T10:00:00Z',
    cutoff: '2025-10-06T10:00:00Z',
    objects: manifest.objects.map(object => ({
      ...object,
      versionId: 'original',
      etag: '"original"',
    })),
  });
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});

it('denies ordinary readers and caller physical authority before private observations', async () => {
  for (const role of ['viewer', 'analyst'] as const)
    await expect(
      startTeamArchiveExpiry({ ...actor, role }, body),
    ).rejects.toMatchObject({ statusCode: 403 });
  for (const extra of [
    { endpoint: 'https://caller.invalid' },
    { objects: manifest.objects },
    { cutoff: '2026-10-06T10:00:00Z' },
    { teamId: actor.teamId },
  ])
    await expect(
      startTeamArchiveExpiry(actor, { ...body, ...extra }),
    ).rejects.toThrow();
  expect(preparation.prepareOriginalArchiveExpiry).not.toHaveBeenCalled();
  expect(safety.inspectArchiveBucketSafety).not.toHaveBeenCalled();
});

it('admits only the authenticated original manifest and hides private pins from the result', async () => {
  await expect(
    startTeamArchiveExpiry(actor, {
      ...body,
      pipelineId: new mongoose.Types.ObjectId().toString(),
    }),
  ).rejects.toMatchObject({ statusCode: 404 });
  const job = await startTeamArchiveExpiry(actor, body);
  expect(job).toMatchObject({
    pipelineId,
    manifestId: manifest.manifestId,
    status: 'queued',
  });
  expect(JSON.stringify(job)).not.toContain('archive.internal');
  expect(JSON.stringify(job)).not.toContain('original.parquet');
  expect(
    (await ArchiveExpiryJob.findOne({ teamId: actor.teamId }).orFail())
      .authority,
  ).toBeUndefined();
  expect(
    (await StoragePolicy.findOne({ teamId: actor.teamId }).orFail()).mutation
      ?.id,
  ).toBe(job.jobId);
});

it('refuses stale, held or busy policy before storage inspection', async () => {
  await expect(
    startTeamArchiveExpiry(actor, { ...body, expectedVersion: 2 }),
  ).rejects.toMatchObject({ statusCode: 409 });
  await StoragePolicy.updateOne(
    { teamId: actor.teamId },
    {
      $set: {
        holds: [
          {
            id: randomUUID(),
            reason: 'Preserve evidence',
            createdBy: actor.actorId,
            createdAt: new Date(),
          },
        ],
      },
    },
  );
  await expect(startTeamArchiveExpiry(actor, body)).rejects.toMatchObject({
    statusCode: 409,
  });
  expect(preparation.prepareOriginalArchiveExpiry).not.toHaveBeenCalled();
  expect(safety.inspectArchiveBucketSafety).not.toHaveBeenCalled();
});

it('does not authorize deletion from inaccessible bucket controls or an age-observation failure', async () => {
  jest.spyOn(safety, 'inspectArchiveBucketSafety').mockResolvedValue({
    versioning: 'unavailable',
    automaticExpiry: 'unavailable',
  });
  await expect(startTeamArchiveExpiry(actor, body)).rejects.toMatchObject({
    statusCode: 503,
  });
  expect(await ArchiveExpiryJob.countDocuments({ teamId: actor.teamId })).toBe(
    0,
  );
  expect(
    (await StoragePolicy.findOne({ teamId: actor.teamId }).orFail()).mutation,
  ).toBeUndefined();
});

it('requires reasoned current-version recovery and records a separate linked privileged audit', async () => {
  const job = await startTeamArchiveExpiry(actor, body);
  jest
    .spyOn(physical, 'submitExactArchiveVersionExpiry')
    .mockRejectedValue(new Error('Storage absence unknown'));
  await expect(
    runArchiveExpiryJob(actor.teamId, job.jobId, randomUUID()),
  ).rejects.toThrow();
  const interrupted = await ArchiveExpiryJob.findOne({
    teamId: actor.teamId,
    jobId: job.jobId,
  }).orFail();
  const consent = {
    expectedVersion: interrupted.version,
    reason: 'Reconcile the same immutable original version',
  };
  await expect(
    reconcileTeamArchiveExpiryJob(
      { ...actor, role: 'viewer' },
      job.jobId,
      consent,
    ),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    reconcileTeamArchiveExpiryJob(actor, job.jobId, {
      ...consent,
      expectedVersion: 1,
    }),
  ).rejects.toMatchObject({ statusCode: 409 });
  const queued = await reconcileTeamArchiveExpiryJob(actor, job.jobId, consent);
  expect(queued).toMatchObject({
    status: 'queued',
    version: interrupted.version + 1,
  });
  await expect(
    reconcileTeamArchiveExpiryJob(actor, job.jobId, consent),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(
    await PrivilegedAudit.findOne({
      teamId: actor.teamId,
      operation: 'storage.archive.reconcile',
    }).lean(),
  ).toMatchObject({
    reason: consent.reason,
    outcome: 'allowed',
    parentCorrelationId: interrupted.correlationId,
  });
  expect(
    (await StoragePolicy.findOne({ teamId: actor.teamId }).orFail()).mutation
      ?.id,
  ).toBe(job.jobId);
});

it('keeps the original fence when a recovery endpoint differs from the admitted authority', async () => {
  const job = await startTeamArchiveExpiry(actor, body);
  jest
    .spyOn(physical, 'submitExactArchiveVersionExpiry')
    .mockRejectedValue(new Error('Storage absence unknown'));
  await expect(
    runArchiveExpiryJob(actor.teamId, job.jobId, randomUUID()),
  ).rejects.toThrow();
  const interrupted = await ArchiveExpiryJob.findOne({
    teamId: actor.teamId,
    jobId: job.jobId,
  }).orFail();
  jest
    .spyOn(configuration, 'productionLakeConfigurationFromEnvironment')
    .mockReturnValue({
      ...ownedConfiguration,
      storageEndpoint: 'https://replacement.internal',
    });
  await expect(
    reconcileTeamArchiveExpiryJob(actor, job.jobId, {
      expectedVersion: interrupted.version,
      reason: 'Review the existing original version',
    }),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(
    (await ArchiveExpiryJob.findOne({ teamId: actor.teamId }).orFail()).status,
  ).toBe('reconciliation-required');
  expect(
    (await StoragePolicy.findOne({ teamId: actor.teamId }).orFail()).mutation
      ?.id,
  ).toBe(job.jobId);
});
