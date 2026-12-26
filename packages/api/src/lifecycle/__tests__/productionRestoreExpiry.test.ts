import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { RestoreManifestAuthoritySchema } from '@/lake/archivePersistedContracts';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import { ProductionClickHouseReplayClient } from '@/lifecycle/productionReplayClickHouse';

jest.mock('@/lake/archiveEvidenceReader', () => ({
  getOwnedArchiveManifest: jest.fn(),
}));
jest.mock('@/governance/archiveExpiryStatus', () => ({
  readArchiveExpiryState: jest.fn(),
}));
jest.retryTimes(0);
const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  fenceEpoch: 1,
};
const manifest = RestoreManifestAuthoritySchema.parse({
  version: 'clicksec-parquet-manifest-v1',
  manifestId: '60000000-0000-4000-8000-000000000099',
  manifestHash: 'a'.repeat(64),
  teamId: owner.teamId,
  pipelineId: owner.pipelineId,
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 1,
  totalBytes: 32,
  writeClosed: true,
  objects: [
    {
      key: `${deriveParquetOwnerPrefix(owner)}/exports/original/part.parquet`,
      checksum: 'd'.repeat(64),
      bytes: 32,
    },
  ],
});
const horizon = {
  profile: 'small-restore' as const,
  owner,
  identity: {
    version: 'clicksec.event-id.v1' as const,
    hash: manifest.identityHash,
    count: 1,
  },
  destination: {
    kind: 'clickhouse' as const,
    destinationId: '60000000-0000-4000-8000-000000000001',
    duplicatePolicy: 'exact-id-logical' as const,
  },
  source: {
    kind: 'manifest' as const,
    manifestId: manifest.manifestId,
    manifestHash: manifest.manifestHash,
  },
};
const create = () =>
  new ProductionClickHouseReplayClient(
    {
      enabled: true,
      clickhouseUrl: 'http://127.0.0.1:9',
      staleAfterMs: 60000,
      observationPrecisionMs: 1000,
    },
    horizon,
    { url: 'http://127.0.0.1:9', database: 'owned', table: 'otel_logs' },
  );
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getOwnedArchiveManifest).mockResolvedValue(manifest);
  jest.mocked(readArchiveExpiryState).mockResolvedValue('available');
});
it.each(['expiring', 'expired'] as const)(
  'refuses a default production restore before any object read when its exact original is %s',
  async state => {
    jest.mocked(readArchiveExpiryState).mockResolvedValue(state);
    const client = create();
    try {
      await expect(client.getManifest(manifest.manifestId)).rejects.toThrow(
        /expiry|expired|expiring/i,
      );
    } finally {
      await client.close();
    }
  },
);
it('preserves a retained original and refuses unobserved expiry authority before reading bytes', async () => {
  const client = create();
  try {
    await expect(
      client.getManifest(manifest.manifestId),
    ).resolves.toMatchObject({
      manifestId: manifest.manifestId,
      objects: manifest.objects,
    });
    expect(readArchiveExpiryState).toHaveBeenCalledWith(manifest);
    jest
      .mocked(readArchiveExpiryState)
      .mockRejectedValueOnce(new Error('Unobserved original receipt'));
    await expect(client.getManifest(manifest.manifestId)).rejects.toThrow(
      'Unobserved original receipt',
    );
  } finally {
    await client.close();
  }
});
