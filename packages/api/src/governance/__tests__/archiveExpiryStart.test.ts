import { claimPreparedArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import { startTeamArchiveExpiry } from '@/governance/archiveExpiryJobs';
import { headArchiveObject } from '@/lake/archiveStorage';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';

jest.retryTimes(0);
const actor = {
  teamId: '64b000000000000000000001',
  actorId: '64b000000000000000000003',
  role: 'owner' as const,
  parentCorrelationId: '60000000-0000-4000-8000-000000000009',
};
const mockManifest = {
  teamId: actor.teamId,
  pipelineId: '64b000000000000000000002',
  manifestId: '60000000-0000-4000-8000-000000000001',
  version: 'clicksec-parquet-manifest-v2',
  manifestHash: 'a'.repeat(64),
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 1,
  totalBytes: 4,
  writeClosed: true,
  objects: [
    {
      key: `${deriveParquetOwnerPrefix(actor)}/exports/start/original.parquet`,
      checksum: 'd'.repeat(64),
      bytes: 4,
      versionId: 'original',
      etag: '"original"',
    },
  ],
};
const body = {
  pipelineId: mockManifest.pipelineId,
  manifestId: mockManifest.manifestId,
  expectedVersion: 1,
  reason: 'Expire the reviewed archive originals',
};
jest.mock('@/governance/storagePolicy', () => ({
  ensureStoragePolicy: jest.fn(async () => ({
    version: 1,
    archiveRetentionDays: 30,
    holds: [],
  })),
}));
jest.mock('@/lake/archiveEvidenceReader', () => ({
  getOwnedArchiveManifest: jest.fn(async () => mockManifest),
}));
jest.mock('@/lake/productionLakeReader', () => ({
  productionLakeConfigurationFromEnvironment: jest.fn(() => ({
    enabled: true,
    storageEndpoint: 'https://archive.internal',
    storageBucket: 'originals',
    staleAfterMs: 60000,
    observationPrecisionMs: 1000,
  })),
}));
jest.mock('@/lake/archiveBucketSafety', () => ({
  inspectArchiveBucketSafety: jest.fn(async () => ({
    versioning: 'enabled',
    automaticExpiry: 'none',
  })),
}));
jest.mock('@/governance/archiveExpiryAdmission', () => ({
  claimPreparedArchiveExpiryJob: jest.fn(async () => ({ status: 'queued' })),
}));
jest.mock('@/lake/archiveStorage', () => ({
  ...jest.requireActual('@/lake/archiveStorage'),
  headArchiveObject: jest.fn(),
}));
const head = jest.mocked(headArchiveObject);
beforeEach(() => {
  jest.clearAllMocks();
  head.mockResolvedValue({
    bytes: 4,
    versionId: 'original',
    etag: '"original"',
    encryption: 'AES256',
    storageDate: 'Tue, 06 Oct 2026 10:00:00 GMT',
    lastModified: 'Sun, 06 Sep 2026 10:00:00 GMT',
  });
});
it('returns an age conflict rather than storage unavailability without admitting deletion', async () => {
  await expect(startTeamArchiveExpiry(actor, body)).rejects.toMatchObject({
    statusCode: 409,
    message: expect.stringContaining('retention age'),
  });
  expect(claimPreparedArchiveExpiryJob).not.toHaveBeenCalled();
  expect(head).toHaveBeenCalledWith(
    expect.anything(),
    mockManifest.objects[0]?.key,
    'original',
  );
});
it('keeps missing original authority unavailable rather than asserting retention age', async () => {
  head.mockResolvedValue(null);
  await expect(startTeamArchiveExpiry(actor, body)).rejects.toMatchObject({
    statusCode: 503,
  });
  expect(claimPreparedArchiveExpiryJob).not.toHaveBeenCalled();
});
it('carries the normal request audit link into the private observed-age admission', async () => {
  head.mockResolvedValue({
    bytes: 4,
    versionId: 'original',
    etag: '"original"',
    encryption: 'AES256',
    storageDate: 'Tue, 06 Oct 2026 10:00:00 GMT',
    lastModified: 'Sun, 06 Sep 2026 09:59:59 GMT',
  });
  await startTeamArchiveExpiry(actor, body);
  expect(claimPreparedArchiveExpiryJob).toHaveBeenCalledWith(
    expect.objectContaining({
      parentCorrelationId: actor.parentCorrelationId,
      authority: expect.objectContaining({
        observedAt: '2026-10-06T10:00:00.000Z',
      }),
    }),
  );
});
