import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import type {
  LakeArchiveReader,
  LakeArchiveReadResult,
  LakeStatusReader,
} from '@/routers/api/pipelineLake';

import { deriveLakeLayout, type LakeOwner } from './layout';

export type ProductionLakeConfiguration = Readonly<{
  enabled: boolean;
  clickhouseUrl?: string;
  clickhouseUser?: string;
  clickhousePassword?: string;
  storageEndpoint?: string;
  storageBucket?: string;
  storageAccessKey?: string;
  storageSecretKey?: string;
  catalogUrl?: string;
  warehouseId?: string;
  staleAfterMs: number;
  observationPrecisionMs: number;
}>;

type CatalogTable = Readonly<{
  location: string;
  snapshotId: string;
  metadataLocation?: string;
  snapshotIds?: ReadonlyArray<string>;
  observedAt: string;
}>;

export type LakeCatalogClient = Readonly<{
  table(input: {
    warehouseId: string;
    namespace: string;
    table: 'logs_v1';
  }): Promise<CatalogTable>;
}>;

export type LakeQueryClient = Readonly<{
  query(input: {
    query: string;
    params: Record<string, string | number>;
    maximumRows: number;
  }): Promise<ReadonlyArray<Readonly<Record<string, unknown>>>>;
}>;

const UNKNOWN_STATUS = {
  reconciliation: {
    status: 'unknown' as const,
    healthy: false,
    accepted: null,
    committed: null,
    rejected: 0,
    freshness: 'unknown' as const,
    divergence: [],
    evidence: { objectKeyHashes: [] },
    actions: [],
  },
  policy: { version: null, state: 'unknown' as const },
  compaction: { state: 'unknown' as const },
};

const required = (
  configuration: ProductionLakeConfiguration,
  key:
    | 'storageEndpoint'
    | 'storageBucket'
    | 'storageAccessKey'
    | 'storageSecretKey'
    | 'warehouseId',
) => {
  const value =
    key === 'storageEndpoint'
      ? configuration.storageEndpoint
      : key === 'storageBucket'
        ? configuration.storageBucket
        : key === 'storageAccessKey'
          ? configuration.storageAccessKey
          : key === 'storageSecretKey'
            ? configuration.storageSecretKey
            : configuration.warehouseId;
  if (value == null || value.length === 0) {
    throw new Error('Production lake reader configuration is incomplete');
  }
  return value;
};

export const resolvedArchiveUrl = (
  configuration: ProductionLakeConfiguration,
  owner: LakeOwner,
  location: string,
) => {
  const layout = deriveLakeLayout(owner);
  const bucket = required(configuration, 'storageBucket');
  const parsed = new URL(location);
  const expectedPrefix = `/${layout.objectPrefix}/`;
  if (
    parsed.protocol !== 's3:' ||
    parsed.hostname !== bucket ||
    !parsed.pathname.startsWith(expectedPrefix) ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new Error('Catalog table is outside the authenticated owner');
  }
  const endpoint = new URL(required(configuration, 'storageEndpoint'));
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw new Error('Lake storage endpoint must use HTTP or HTTPS');
  }
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/${bucket}${parsed.pathname}`;
  return endpoint.toString();
};

const archiveSql = (query: string) =>
  query.replace(
    'iceberg({archiveUrl:String})',
    'iceberg({archiveUrl:String}, {storageAccessKey:String}, {storageSecretKey:String})',
  );

const freshness = (observedAt: string, now: Date, staleAfterMs: number) => {
  const age = now.getTime() - Date.parse(observedAt);
  return Number.isFinite(age) && age >= 0 && age <= staleAfterMs
    ? ('fresh' as const)
    : ('stale' as const);
};

export class HttpLakeCatalogClient implements LakeCatalogClient {
  constructor(
    private readonly baseUrl: string,
    private readonly requestTimeoutMs = 5_000,
  ) {}

  async table(input: {
    warehouseId: string;
    namespace: string;
    table: 'logs_v1';
  }): Promise<CatalogTable> {
    const base = new URL(this.baseUrl);
    const path = [
      'v1',
      encodeURIComponent(input.warehouseId),
      'namespaces',
      encodeURIComponent(input.namespace),
      'tables',
      encodeURIComponent(input.table),
    ].join('/');
    const response = await fetch(
      new URL(path, `${base.toString().replace(/\/$/, '')}/`),
      {
        signal: AbortSignal.timeout(this.requestTimeoutMs),
        headers: { accept: 'application/json' },
      },
    );
    if (!response.ok) throw new Error('Lake catalog observation failed');
    // Iceberg snapshot IDs are UInt64 and must not pass through a JS number.
    const body: unknown = JSON.parse(
      (await response.text()).replace(
        /("(?:current-snapshot-id|snapshot-id)"\s*:\s*)([0-9]{1,20})(?=[,}\s])/g,
        '$1"$2"',
      ),
    );
    if (body == null || typeof body !== 'object') {
      throw new Error('Lake catalog returned an invalid table');
    }
    const metadata = Reflect.get(body, 'metadata');
    if (metadata == null || typeof metadata !== 'object') {
      throw new Error('Lake catalog returned an invalid table');
    }
    const location = Reflect.get(metadata, 'location');
    const snapshot = Reflect.get(metadata, 'current-snapshot-id');
    const metadataLocation = Reflect.get(body, 'metadata-location');
    const snapshots = Reflect.get(metadata, 'snapshots');
    if (
      typeof location !== 'string' ||
      !['string', 'number', 'bigint'].includes(typeof snapshot)
    ) {
      throw new Error('Lake catalog returned an incomplete table');
    }
    return {
      location,
      snapshotId: String(snapshot),
      ...(typeof metadataLocation === 'string' ? { metadataLocation } : {}),
      ...(Array.isArray(snapshots)
        ? {
            snapshotIds: snapshots.map(snapshot =>
              String(Reflect.get(snapshot, 'snapshot-id')),
            ),
          }
        : {}),
      observedAt: new Date().toISOString(),
    };
  }
}

export class ClickHouseLakeQueryClient implements LakeQueryClient {
  private readonly client;

  constructor(configuration: ProductionLakeConfiguration) {
    if (configuration.clickhouseUrl == null) {
      throw new Error('Production lake reader configuration is incomplete');
    }
    this.client = createNativeClient({
      url: configuration.clickhouseUrl,
      username: configuration.clickhouseUser,
      password: configuration.clickhousePassword,
      request_timeout: 10_000,
      application: 'clicksec-lake-reader',
    });
  }

  async query(input: {
    query: string;
    params: Record<string, string | number>;
    maximumRows: number;
  }) {
    const response = await this.client.query({
      query: input.query,
      query_params: input.params,
      format: 'JSONEachRow',
      clickhouse_settings: {
        readonly: 2,
        output_format_json_quote_64bit_integers: true,
        output_format_json_quote_64bit_floats: true,
        max_execution_time: 20,
        max_memory_usage: 268435456,
        max_threads: 2,
        max_result_rows: input.maximumRows,
        result_overflow_mode: 'throw',
      },
    });
    const body: unknown = await response.json();
    if (
      !Array.isArray(body) ||
      body.some(row => row == null || typeof row !== 'object')
    ) {
      throw new Error('Lake query returned an invalid result');
    }
    if (body.length > input.maximumRows) {
      throw new Error('Lake query exceeded its row bound');
    }
    return body as ReadonlyArray<Readonly<Record<string, unknown>>>;
  }
  async close() {
    await this.client.close();
  }
}

export const productionLakeConfigurationFromEnvironment =
  (): ProductionLakeConfiguration => ({
    enabled: process.env.CLICKSEC_LAKE_READER_ENABLED === 'true',
    clickhouseUrl: process.env.CLICKSEC_LAKE_CLICKHOUSE_URL,
    clickhouseUser: process.env.CLICKSEC_LAKE_CLICKHOUSE_USER,
    clickhousePassword: process.env.CLICKSEC_LAKE_CLICKHOUSE_PASSWORD,
    storageEndpoint: process.env.CLICKSEC_LAKE_STORAGE_ENDPOINT,
    storageBucket: process.env.CLICKSEC_LAKE_STORAGE_BUCKET,
    storageAccessKey: process.env.CLICKSEC_LAKE_STORAGE_ACCESS_KEY,
    storageSecretKey: process.env.CLICKSEC_LAKE_STORAGE_SECRET_KEY,
    catalogUrl: process.env.CLICKSEC_LAKE_CATALOG_URL,
    warehouseId: process.env.CLICKSEC_LAKE_WAREHOUSE_ID,
    staleAfterMs: 30_000,
    observationPrecisionMs: 1_000,
  });

export function createProductionLakeReaders(
  configuration: ProductionLakeConfiguration,
  dependencies: {
    catalog?: LakeCatalogClient;
    database?: LakeQueryClient;
    now?: () => Date;
  } = {},
): { archive: LakeArchiveReader; status: LakeStatusReader } {
  const now = dependencies.now ?? (() => new Date());
  if (!configuration.enabled) {
    return {
      archive: {
        read: async () => ({
          status: 'unknown',
          freshness: 'unknown',
          rows: [],
        }),
      },
      status: {
        read: async () => ({
          ...UNKNOWN_STATUS,
          now: now().toISOString(),
          staleAfterMs: configuration.staleAfterMs,
          observationPrecisionMs: configuration.observationPrecisionMs,
        }),
      },
    };
  }
  const catalog =
    dependencies.catalog ??
    new HttpLakeCatalogClient(
      configuration.catalogUrl ??
        (() => {
          throw new Error('Production lake reader configuration is incomplete');
        })(),
    );
  const database =
    dependencies.database ?? new ClickHouseLakeQueryClient(configuration);

  const tableFor = async (owner: LakeOwner) => {
    const layout = deriveLakeLayout(owner);
    const table = await catalog.table({
      warehouseId: required(configuration, 'warehouseId'),
      namespace: layout.namespace,
      table: layout.table,
    });
    return {
      ...table,
      archiveUrl: resolvedArchiveUrl(configuration, owner, table.location),
    };
  };

  const archive: LakeArchiveReader = {
    read: async input => {
      try {
        const table = await tableFor(input.owner);
        const resultFreshness = freshness(
          table.observedAt,
          now(),
          configuration.staleAfterMs,
        );
        const maximumRows = Number(input.query.params.limit);
        const rows = await database.query({
          query: archiveSql(input.query.sql),
          params: {
            ...input.query.params,
            archiveUrl: table.archiveUrl,
            storageAccessKey: required(configuration, 'storageAccessKey'),
            storageSecretKey: required(configuration, 'storageSecretKey'),
          },
          maximumRows,
        });
        return {
          status: resultFreshness === 'fresh' ? 'available' : 'stale',
          freshness: resultFreshness,
          observedAt: table.observedAt,
          rows,
        } satisfies LakeArchiveReadResult;
      } catch {
        return { status: 'error', freshness: 'unknown', rows: [] };
      }
    },
  };

  const status: LakeStatusReader = {
    read: async owner => {
      const observedNow = now();
      try {
        const table = await tableFor(owner);
        const rows = await database.query({
          query:
            'SELECT toString(count()) AS committed FROM iceberg({archiveUrl:String}, {storageAccessKey:String}, {storageSecretKey:String}) WHERE team_token={teamToken:String} LIMIT 1',
          params: {
            archiveUrl: table.archiveUrl,
            storageAccessKey: required(configuration, 'storageAccessKey'),
            storageSecretKey: required(configuration, 'storageSecretKey'),
            teamToken: deriveLakeLayout(owner).teamToken,
          },
          maximumRows: 1,
        });
        const committed = Number(rows[0]?.committed);
        if (!Number.isSafeInteger(committed) || committed < 0) {
          throw new Error('Lake count observation is invalid');
        }
        const observedFreshness = freshness(
          table.observedAt,
          observedNow,
          configuration.staleAfterMs,
        );
        return {
          reconciliation: {
            status: 'partial',
            healthy: false,
            accepted: null,
            committed,
            rejected: 0,
            freshness: observedFreshness,
            divergence: [],
            evidence: {
              snapshotId: table.snapshotId,
              objectKeyHashes: [],
            },
            actions: [],
          },
          policy: {
            version: 'clicksec-lake-lifecycle/v1',
            state: 'active',
            observedAt: table.observedAt,
          },
          compaction: { state: 'unknown' },
          now: observedNow.toISOString(),
          staleAfterMs: configuration.staleAfterMs,
          observationPrecisionMs: configuration.observationPrecisionMs,
        };
      } catch {
        return {
          ...UNKNOWN_STATUS,
          reconciliation: {
            ...UNKNOWN_STATUS.reconciliation,
            status: 'failed',
            divergence: ['lake-observation-failed'],
          },
          now: observedNow.toISOString(),
          staleAfterMs: configuration.staleAfterMs,
          observationPrecisionMs: configuration.observationPrecisionMs,
        };
      }
    },
  };
  return { archive, status };
}

let testReaders: ReturnType<typeof createProductionLakeReaders> | undefined;

export function setProductionLakeReadersForTests(
  readers?: ReturnType<typeof createProductionLakeReaders>,
) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('test lake reader injection is unavailable');
  }
  testReaders = readers;
}

export function getProductionLakeReaders() {
  return (
    testReaders ??
    createProductionLakeReaders(productionLakeConfigurationFromEnvironment())
  );
}
