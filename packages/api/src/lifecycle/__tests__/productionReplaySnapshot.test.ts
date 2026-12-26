import { deriveLakeLayout } from '@/lake/layout';
import {
  ClickHouseLakeQueryClient,
  HttpLakeCatalogClient,
} from '@/lake/productionLakeReader';
import { ProductionClickHouseReplayClient } from '@/lifecycle/productionReplayClickHouse';
import type { ReplayHorizon } from '@/lifecycle/replayContract';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  fenceEpoch: 1,
};
const layout = deriveLakeLayout(owner);
const lake = {
  enabled: true,
  clickhouseUrl: 'http://localhost:8123',
  storageEndpoint: 'https://storage.test',
  storageBucket: 'archive',
  storageAccessKey: 'access',
  storageSecretKey: 'secret',
  catalogUrl: 'https://catalog.test',
  warehouseId: 'warehouse',
  staleAfterMs: 30000,
  observationPrecisionMs: 1000,
};
const horizon: ReplayHorizon = {
  profile: 'durable-long',
  owner,
  identity: { version: 'clicksec.event-id.v1', hash: 'a'.repeat(64), count: 1 },
  destination: {
    kind: 'clickhouse',
    destinationId: '60000000-0000-4000-8000-000000000001',
    duplicatePolicy: 'exact-id-logical',
  },
  source: {
    kind: 'archive',
    namespace: layout.namespace,
    table: 'logs_v1',
    snapshotId: '42',
    metadataLocation: `s3://archive/${layout.objectPrefix}/table/metadata/00042.json`,
    start: '2026-09-03T20:00:00.000Z',
    end: '2026-09-03T21:00:00.000Z',
    filters: [],
  },
};

describe('production replay snapshot selection', () => {
  afterEach(() => jest.restoreAllMocks());
  it('pins the reader to snapshot and immutable metadata even after a newer commit', async () => {
    jest.spyOn(HttpLakeCatalogClient.prototype, 'table').mockResolvedValue({
      location: `s3://archive/${layout.objectPrefix}/table`,
      snapshotId: '43',
      metadataLocation: `s3://archive/${layout.objectPrefix}/table/metadata/00043.json`,
      observedAt: new Date().toISOString(),
    });
    const query = jest
      .spyOn(ClickHouseLakeQueryClient.prototype, 'query')
      .mockResolvedValue([]);
    const client = new ProductionClickHouseReplayClient(lake, horizon, {
      url: 'http://localhost:8123',
      database: 'default',
      table: 'otel_logs',
    });
    await client.readArchive({ ...horizon.source, maximumRecords: 1 });
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.stringContaining(
          'iceberg_snapshot_id={snapshotId:UInt64}',
        ),
        params: expect.objectContaining({
          snapshotId: '42',
          metadataPath: 'metadata/00042.json',
        }),
      }),
    );
    expect(query.mock.calls[0][0].query).toContain(
      'iceberg_metadata_file_path={metadataPath:String}',
    );
  });
  it('refuses missing immutable metadata instead of reading current table contents', async () => {
    jest.spyOn(HttpLakeCatalogClient.prototype, 'table').mockResolvedValue({
      location: `s3://archive/${layout.objectPrefix}/table`,
      snapshotId: '42',
      observedAt: new Date().toISOString(),
    });
    const client = new ProductionClickHouseReplayClient(
      lake,
      {
        ...horizon,
        source: { ...horizon.source, metadataLocation: undefined },
      },
      { url: 'http://localhost:8123', database: 'default', table: 'otel_logs' },
    );
    await expect(
      client.readArchive({ ...horizon.source, maximumRecords: 1 }),
    ).rejects.toThrow('metadata');
  });
});
