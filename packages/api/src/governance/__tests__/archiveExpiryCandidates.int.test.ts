import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import { listTeamArchiveExpiryCandidates } from '@/governance/archiveExpiryCandidates';
import * as physical from '@/governance/archiveExpiryPhysical';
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

jest.retryTimes(0);
const teamId = new mongoose.Types.ObjectId().toString();
const foreignTeam = new mongoose.Types.ObjectId().toString();
const actor = {
  teamId,
  actorId: new mongoose.Types.ObjectId().toString(),
  role: 'owner' as const,
};
const manifest: LakeExportManifestAuthority = {
  teamId,
  pipelineId: new mongoose.Types.ObjectId().toString(),
  manifestId: randomUUID(),
  version: 'clicksec-parquet-manifest-v2',
  manifestHash: 'a'.repeat(64),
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
      key: `${deriveParquetOwnerPrefix({ teamId })}/exports/candidates/part.parquet`,
      checksum: 'e'.repeat(64),
      bytes: 4,
      versionId: 'original',
      etag: '"original"',
    },
  ],
};
async function cleanup() {
  await Promise.all([
    LakeExportManifestModel.deleteMany({
      team: { $in: [teamId, foreignTeam] },
    }),
    ArchiveExpiryJob.deleteMany({ teamId }),
    StoragePolicy.deleteMany({ teamId }),
    PrivilegedAudit.deleteMany({ teamId }),
  ]);
}
const uri = requireScratchMongoUri(
  'CLICKSEC_GOVERNANCE_TEST_MONGO_URI',
  GOVERNANCE_DATABASE,
);
beforeAll(async () => {
  await mongoose.connect(uri);
  await Promise.all([
    LakeExportManifestModel.init(),
    ArchiveExpiryJob.init(),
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
    pipeline: manifest.pipelineId,
  });
});
afterEach(() => {
  jest.restoreAllMocks();
});
afterAll(async () => {
  await cleanup();
  await mongoose.disconnect();
});

it('lists owned immutable originals even after their pipeline is removed, without exposing private pins or guessing storage age', async () => {
  await LakeExportManifestModel.create([
    {
      ...manifest,
      team: foreignTeam,
      pipeline: manifest.pipelineId,
      manifestId: randomUUID(),
    },
    {
      ...manifest,
      team: teamId,
      pipeline: manifest.pipelineId,
      version: 'clicksec-parquet-manifest-v1',
      manifestId: randomUUID(),
    },
  ]);
  const result = await listTeamArchiveExpiryCandidates(actor);
  expect(result.archives).toHaveLength(1);
  expect(result.archives[0]).toMatchObject({
    manifestId: manifest.manifestId,
    pipelineId: manifest.pipelineId,
    signal: 'logs',
    table: 'otel_logs',
    rowCount: 1,
    totalBytes: 4,
    status: 'available',
    storageAge: 'unobserved',
  });
  expect(JSON.stringify(result)).not.toContain('original');
  expect(JSON.stringify(result)).not.toContain('part.parquet');
  expect(JSON.stringify(result)).not.toContain(manifest.manifestHash);
  await expect(
    listTeamArchiveExpiryCandidates({ ...actor, role: 'viewer' }),
  ).rejects.toMatchObject({ statusCode: 403 });
});
it('reports queued and audited complete metadata separately and never labels either as eligible by export date', async () => {
  const job = await claimPreparedArchiveExpiryJob({
    ...actor,
    reason: 'Review original archive expiry',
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
  expect(
    (await listTeamArchiveExpiryCandidates(actor)).archives[0]?.status,
  ).toBe('expiring');
  jest
    .spyOn(configuration, 'productionLakeConfigurationFromEnvironment')
    .mockReturnValue({
      enabled: true,
      storageEndpoint: 'https://archive.internal',
      storageBucket: 'originals',
      staleAfterMs: 60000,
      observationPrecisionMs: 1000,
    });
  jest
    .spyOn(physical, 'submitExactArchiveVersionExpiry')
    .mockResolvedValue(true);
  await runArchiveExpiryJob(teamId, job.jobId, randomUUID());
  expect(
    (await listTeamArchiveExpiryCandidates(actor)).archives[0],
  ).toMatchObject({
    status: 'expired',
    storageAge: 'unobserved',
  });
});
it('bounds the operator listing and keeps unreadable native authority unavailable', async () => {
  await LakeExportManifestModel.insertMany(
    Array.from({ length: 55 }, () => ({
      ...manifest,
      team: teamId,
      pipeline: manifest.pipelineId,
      manifestId: randomUUID(),
      nativeSchema: undefined,
    })),
  );
  const result = await listTeamArchiveExpiryCandidates(actor);
  expect(result.archives).toHaveLength(50);
  expect(
    result.archives.some(archive => archive.status === 'unavailable'),
  ).toBe(true);
});
