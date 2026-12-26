import { buildArchiveQuery } from '@/lake/archiveQuery';
import {
  createProductionLakeReaders,
  type LakeCatalogClient,
  type LakeQueryClient,
} from '@/lake/productionLakeReader';

const owner = {
  teamId: '507f1f77bcf86cd799439011',
  pipelineId: '507f191e810c19729de860ea',
};

const configuration = {
  enabled: true,
  storageEndpoint: 'http://rustfs:9000',
  storageBucket: 'clicksec-lake',
  storageAccessKey: 'reader-access',
  storageSecretKey: 'reader-secret',
  warehouseId: '123e4567-e89b-12d3-a456-426614174000',
  staleAfterMs: 30_000,
  observationPrecisionMs: 1_000,
};

const query = buildArchiveQuery(owner, {
  start: '2026-09-03T20:00:00.000Z',
  end: '2026-09-03T21:00:00.000Z',
  limit: 100,
  filters: [],
});

describe('production lake readers', () => {
  it('resolves only the owned catalog table and executes a bounded read', async () => {
    const calls: unknown[] = [];
    const catalog: LakeCatalogClient = {
      table: jest.fn(async input => {
        calls.push(input);
        return {
          location:
            's3://clicksec-lake/tenants/2a8254a7178b8712d7105e29/logs/v1/table',
          snapshotId: '42',
          observedAt: '2026-09-03T20:00:05.000Z',
        };
      }),
    };
    const database: LakeQueryClient = {
      query: jest.fn(async input => {
        calls.push(input);
        return [{ event_id: 'event-1', body: 'one' }];
      }),
    };
    const readers = createProductionLakeReaders(configuration, {
      catalog,
      database,
      now: () => new Date('2026-09-03T20:00:06.000Z'),
    });

    await expect(readers.archive.read({ owner, query })).resolves.toEqual({
      status: 'available',
      freshness: 'fresh',
      observedAt: '2026-09-03T20:00:05.000Z',
      rows: [{ event_id: 'event-1', body: 'one' }],
    });
    expect(calls[0]).toMatchObject({
      warehouseId: configuration.warehouseId,
      namespace: expect.stringMatching(/^clicksec_[a-f0-9]{24}$/),
      table: 'logs_v1',
    });
    expect(calls[1]).toMatchObject({
      maximumRows: 100,
      query: expect.stringContaining('team_token={teamToken:String}'),
      params: expect.objectContaining({
        archiveUrl: expect.stringMatching(
          /^http:\/\/rustfs:9000\/clicksec-lake\/tenants\//,
        ),
        storageAccessKey: 'reader-access',
        storageSecretKey: 'reader-secret',
      }),
    });
  });

  it('fails closed when catalog storage escapes the owned tenant prefix', async () => {
    const catalog: LakeCatalogClient = {
      table: async () => ({
        location: 's3://clicksec-lake/tenants/foreign/logs/v1/table',
        snapshotId: '42',
        observedAt: '2026-09-03T20:00:05.000Z',
      }),
    };
    const database: LakeQueryClient = {
      query: jest.fn(async () => []),
    };
    const readers = createProductionLakeReaders(configuration, {
      catalog,
      database,
      now: () => new Date('2026-09-03T20:00:06.000Z'),
    });

    await expect(readers.archive.read({ owner, query })).resolves.toMatchObject(
      { status: 'error', freshness: 'unknown', rows: [] },
    );
    expect(database.query).not.toHaveBeenCalled();
  });

  it('projects a real catalog and row-count observation without inventing acceptance', async () => {
    const catalog: LakeCatalogClient = {
      table: async () => ({
        location:
          's3://clicksec-lake/tenants/2a8254a7178b8712d7105e29/logs/v1/table',
        snapshotId: '42',
        observedAt: '2026-09-03T20:00:05.000Z',
      }),
    };
    const database: LakeQueryClient = {
      query: async () => [{ committed: '7' }],
    };
    const readers = createProductionLakeReaders(configuration, {
      catalog,
      database,
      now: () => new Date('2026-09-03T20:00:06.000Z'),
    });

    await expect(readers.status.read(owner)).resolves.toMatchObject({
      reconciliation: {
        status: 'partial',
        accepted: null,
        committed: 7,
        freshness: 'fresh',
        evidence: { snapshotId: '42', objectKeyHashes: [] },
      },
      policy: { version: 'clicksec-lake-lifecycle/v1', state: 'active' },
      compaction: { state: 'unknown' },
    });
  });

  it('returns honest unknown state when the production reader is disabled', async () => {
    const readers = createProductionLakeReaders({
      ...configuration,
      enabled: false,
    });

    await expect(readers.archive.read({ owner, query })).resolves.toEqual({
      status: 'unknown',
      freshness: 'unknown',
      rows: [],
    });
    await expect(readers.status.read(owner)).resolves.toMatchObject({
      reconciliation: { status: 'unknown', accepted: null, committed: null },
      policy: { version: null, state: 'unknown' },
    });
  });
});
