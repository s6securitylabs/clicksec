import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import {
  claimArchiveExpiryJob,
  completeArchiveExpiryJob,
  journalArchiveExpiryStep,
  recordArchiveExpiryStep,
} from '@/governance/archiveExpiryJobStore';
import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
import { inspectArchiveHoldProtection } from '@/governance/archiveHoldProtection';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { resolveArchiveEvidence } from '@/lake/archiveEvidenceReader';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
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
const manifestId = randomUUID();
const workerId = randomUUID();
const manifest: LakeExportManifestAuthority = {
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
  contentHash: 'd'.repeat(64),
  nativeSchema: [{ name: 'Timestamp', type: 'DateTime64(9)' }],
  sourceRange: { start: '2020-01-01T00:00:00Z', end: '2020-01-02T00:00:00Z' },
  objects: [
    {
      key: `${deriveParquetOwnerPrefix({ teamId })}/exports/expiry/part.parquet`,
      versionId: 'original',
      etag: '"original"',
      bytes: 4,
      checksum: 'e'.repeat(64),
    },
  ],
};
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
    StoragePolicy.deleteMany({ teamId }),
    ArchiveExpiryJob.deleteMany({ teamId }),
    PrivilegedAudit.deleteMany({ teamId }),
    LakeExportManifestModel.deleteMany({ team: teamId }),
  ]);
beforeEach(async () => {
  await cleanup();
  await ensureStoragePolicy(teamId);
  await LakeExportManifestModel.create({
    ...manifest,
    team: teamId,
    pipeline: pipelineId,
  });
});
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
    authority: {
      endpoint: 'https://archive.internal',
      bucket: 'originals',
      manifestHash: manifest.manifestHash,
      retentionDays: 365,
      observedAt: '2026-10-06T10:00:00Z',
      cutoff: '2025-10-06T10:00:00Z',
      objects: manifest.objects,
    },
  });

it('requires a complete audited tombstone and keeps interrupted expiry separate', async () => {
  await expect(readArchiveExpiryState(manifest)).resolves.toBe('available');
  const job = await admit();
  await expect(readArchiveExpiryState(manifest)).resolves.toBe('expiring');
  const claimed = await claimArchiveExpiryJob(teamId, job.jobId, workerId);
  if (!claimed) throw new Error('Owned expiry lease unavailable');
  const { leaseToken } = claimed;
  await journalArchiveExpiryStep(teamId, job.jobId, workerId, 0, leaseToken);
  await recordArchiveExpiryStep(teamId, job.jobId, workerId, 0, leaseToken);
  await expect(readArchiveExpiryState(manifest)).resolves.toBe('expiring');
  await completeArchiveExpiryJob(teamId, job.jobId, workerId, leaseToken);
  await expect(readArchiveExpiryState(manifest)).resolves.toBe('expired');
  await expect(
    readArchiveExpiryState({ ...manifest, manifestHash: 'f'.repeat(64) }),
  ).rejects.toThrow();
  await expect(
    readArchiveExpiryState({
      ...manifest,
      teamId: new mongoose.Types.ObjectId().toString(),
    }),
  ).resolves.toBe('available');
});

it('refuses forged completion, incomplete steps or missing durable audit outcome', async () => {
  const job = await admit();
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId: job.jobId },
    {
      $set: { status: 'complete', completedAt: new Date() },
    },
  );
  await expect(readArchiveExpiryState(manifest)).rejects.toThrow();
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId: job.jobId },
    {
      $set: { 'steps.$[].state': 'complete' },
    },
  );
  await expect(readArchiveExpiryState(manifest)).rejects.toThrow();
  const stored = await ArchiveExpiryJob.findOne({
    teamId,
    jobId: job.jobId,
  }).orFail();
  await PrivilegedAudit.updateOne(
    { teamId, correlationId: stored.correlationId },
    {
      $set: { outcome: 'allowed', statusCode: 200, completedAt: new Date() },
    },
  );
  await expect(readArchiveExpiryState(manifest)).resolves.toBe('expired');
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId: job.jobId },
    {
      $set: { 'steps.0.index': 1 },
    },
  );
  await expect(readArchiveExpiryState(manifest)).rejects.toThrow();
});

it('reports expired evidence only from matching tombstone authority, without accessing cold bytes', async () => {
  const job = await admit();
  const input = {
    teamId,
    pipelineId,
    manifestId,
    signal: 'logs' as const,
    eventIds: ['f'.repeat(64)],
  };
  await expect(resolveArchiveEvidence(input)).resolves.toMatchObject({
    status: 'unavailable',
    rows: [],
  });
  const claimed = await claimArchiveExpiryJob(teamId, job.jobId, workerId);
  if (!claimed) throw new Error('Owned expiry lease unavailable');
  const { leaseToken } = claimed;
  await journalArchiveExpiryStep(teamId, job.jobId, workerId, 0, leaseToken);
  await recordArchiveExpiryStep(teamId, job.jobId, workerId, 0, leaseToken);
  await completeArchiveExpiryJob(teamId, job.jobId, workerId, leaseToken);
  await expect(resolveArchiveEvidence(input)).resolves.toMatchObject({
    status: 'expired',
    rows: [],
    provenance: { manifestId, manifestHash: manifest.manifestHash },
  });
});

it('skips only audited expired originals during hold inspection', async () => {
  const job = await admit();
  const configuration = {
    enabled: true,
    staleAfterMs: 60000,
    observationPrecisionMs: 15000,
  };
  await expect(
    inspectArchiveHoldProtection(teamId, configuration),
  ).rejects.toThrow('expiry is still in progress');
  const claimed = await claimArchiveExpiryJob(teamId, job.jobId, workerId);
  if (!claimed) throw new Error('Owned expiry lease unavailable');
  const { leaseToken } = claimed;
  await journalArchiveExpiryStep(teamId, job.jobId, workerId, 0, leaseToken);
  await recordArchiveExpiryStep(teamId, job.jobId, workerId, 0, leaseToken);
  await completeArchiveExpiryJob(teamId, job.jobId, workerId, leaseToken);
  await expect(
    inspectArchiveHoldProtection(teamId, configuration),
  ).resolves.toMatchObject({ manifests: 0, objects: 0 });
  await ArchiveExpiryJob.updateOne(
    { teamId, jobId: job.jobId },
    { $set: { 'steps.0.index': 1 } },
  );
  await expect(
    inspectArchiveHoldProtection(teamId, configuration),
  ).rejects.toThrow();
});
