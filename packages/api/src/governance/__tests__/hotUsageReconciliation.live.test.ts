import { z } from 'zod';

import {
  type HotUsageFixtureMetadata,
  reserveHotUsageReconciliationFixture,
} from '@/governance/testSupport/hotUsageReconciliationFixture';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';
import { managedHotTables } from '@/services/provisioning/managedSchema';

jest.retryTimes(0);
const live =
  process.env.CLICKSEC_HOT_USAGE_RECONCILIATION_LIVE === 'true'
    ? describe
    : describe.skip;

// Restated independently so an incorrect production table list cannot pass twice.
const expectedHotTables = [
  'otel_logs',
  'otel_traces',
  'otel_metrics_gauge',
  'otel_metrics_sum',
  'otel_metrics_histogram',
  'otel_metrics_exponential_histogram',
  'otel_metrics_summary',
  'hyperdx_sessions',
] as const;
const integer = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,19})$/)
  .refine(value => BigInt(value) <= 18_446_744_073_709_551_615n);
const counts = z.object({
  rows: integer,
  compressedBytes: integer,
  uncompressedBytes: integer,
});
const parts = z.array(
  counts.extend({ table: z.string(), partName: z.string() }),
);
const availableHot = counts.extend({
  status: z.literal('available'),
  observedAt: z.string().datetime(),
  tables: z.array(counts.extend({ name: z.enum(expectedHotTables) })).length(8),
});
const usage = z.object({
  version: z.literal('clicksec.usage.v1'),
  observedAt: z.string().datetime(),
  hot: z.discriminatedUnion('status', [
    availableHot,
    z.object({ status: z.literal('unavailable'), reason: z.string() }),
  ]),
  estimates: z.object({
    currency: z.literal('USD'),
    hot: z
      .object({
        amount: z.string().regex(/^(?:0|[1-9][0-9]*)\.[0-9]{6}$/),
        period: z.literal('30-day snapshot'),
      })
      .nullable(),
    complete: z.literal(false),
    assumptions: z.array(z.string()).min(1),
  }),
});
type Counts = z.infer<typeof counts>;
type Fixture = ReturnType<typeof reserveHotUsageReconciliationFixture>;

// This independent oracle consumes raw physical parts. It neither calls the
// production validator/accounting helper nor repeats their grouped table JOIN.
async function readPhysicalOracle(
  fixture: Fixture,
  database: 'owned' | 'foreign',
) {
  const raw = parts
    .max(256)
    .parse(await fixture.perform({ operation: 'observe', database }));
  expect(new Set(raw.map(row => `${row.table}\0${row.partName}`)).size).toBe(
    raw.length,
  );
  const sum = (rows: readonly Counts[]): Counts => ({
    rows: rows.reduce((total, row) => total + BigInt(row.rows), 0n).toString(),
    compressedBytes: rows
      .reduce((total, row) => total + BigInt(row.compressedBytes), 0n)
      .toString(),
    uncompressedBytes: rows
      .reduce((total, row) => total + BigInt(row.uncompressedBytes), 0n)
      .toString(),
  });
  const tables = expectedHotTables.map(name => ({
    name,
    ...sum(raw.filter(row => row.table === name)),
  }));
  return { ...sum(tables), tables, physicalPartCount: raw.length };
}

// The deliberately explicit price is 7,123,456 currency millionths per GiB.
// Only the measured bytes enter this oracle; no monthly traffic is projected.
function expectedAmount(bytes: string) {
  const millionths = (BigInt(bytes) * 7_123_456n) / 1_073_741_824n;
  return `${millionths / 1_000_000n}.${(millionths % 1_000_000n)
    .toString()
    .padStart(6, '0')}`;
}

live('actual owned hot-storage byte and price reconciliation', () => {
  let fixture: Fixture | undefined;
  let product: HotUsageFixtureMetadata | undefined;
  const observations: Record<string, unknown>[] = [];

  function ready() {
    if (!fixture || !product)
      throw new Error('Owned hot-usage fixture did not initialize');
    return { fixture, product };
  }

  async function readUsage() {
    return usage.parse(await ready().fixture.perform({ operation: 'usage' }));
  }

  async function reconcile(label: string) {
    const current = ready();
    const oracle = await readPhysicalOracle(current.fixture, 'owned');
    const snapshot = await readUsage();
    const observed = availableHot.parse(snapshot.hot);
    expect(observed.tables.map(table => table.name).sort()).toEqual(
      [...expectedHotTables].sort(),
    );
    for (const table of oracle.tables)
      expect(observed.tables.find(row => row.name === table.name)).toEqual(
        table,
      );
    expect({
      rows: observed.rows,
      compressedBytes: observed.compressedBytes,
      uncompressedBytes: observed.uncompressedBytes,
    }).toEqual({
      rows: oracle.rows,
      compressedBytes: oracle.compressedBytes,
      uncompressedBytes: oracle.uncompressedBytes,
    });
    expect(snapshot.estimates.hot).toEqual({
      amount: expectedAmount(oracle.compressedBytes),
      period: '30-day snapshot',
    });
    observations.push({
      label,
      oracle,
      hot: observed,
      estimate: snapshot.estimates.hot,
    });
    return oracle;
  }

  beforeAll(async () => {
    if (process.env.JEST_RETRY_TIMES !== '0')
      throw new Error('Explicit zero-retry hot-usage source gate required');
    requireArchiveNativeFetch();
    expect([...managedHotTables].sort()).toEqual([...expectedHotTables].sort());
    // Keep the ownership handle before the first asynchronous setup operation.
    fixture = reserveHotUsageReconciliationFixture();
    product = await fixture.start();
  });

  beforeEach(() => ready().fixture.beginCase());
  afterEach(() => fixture?.endCase());

  afterAll(async () => {
    const receipt = fixture
      ? await fixture.close()
      : {
          sourceOnly: true,
          setupCompleted: false,
          cleanupObserved: false,
          clean: false,
          identity: null,
          unresolved: ['not-reserved'],
        };
    process.stdout.write(
      'CLICKSEC_HOT_USAGE_RECONCILIATION_RECEIPT ' +
        JSON.stringify({
          ...receipt,
          teamId: product?.teamId ?? null,
          database: product?.database ?? null,
          foreignDatabase: product?.foreignDatabase ?? null,
          observations,
          originalTimeoutMs: 30000,
          retries: 0,
        }) +
        '\n',
    );
    expect(receipt.clean).toBe(true);
  });

  it('reports eight physically observed empty tables as zero with an exact zero estimate', async () => {
    const oracle = await reconcile('empty-owned-tables');
    expect(oracle.physicalPartCount).toBe(0);
    expect(oracle.rows).toBe('0');
    expect(oracle.compressedBytes).toBe('0');
    expect(oracle.uncompressedBytes).toBe('0');
    expect(oracle.tables.every(table => table.rows === '0')).toBe(true);
  });

  it('reconciles each populated family and the exact six-decimal snapshot price', async () => {
    const current = ready();
    await current.fixture.perform({ operation: 'populate' });
    const oracle = await reconcile('populated-owned-tables');
    expect(oracle.rows).toBe('36');
    expect(oracle.tables.map(table => table.rows)).toEqual(
      expectedHotTables.map((_table, index) => String(index + 1)),
    );
    expect(BigInt(oracle.compressedBytes)).toBeGreaterThan(0n);
    expect(BigInt(oracle.uncompressedBytes)).toBeGreaterThan(0n);
  });

  it('excludes another disposable database with the same table name from owned bytes and price', async () => {
    const current = ready();
    const before = await reconcile('before-foreign-data');
    await current.fixture.perform({ operation: 'foreign' });
    const foreign = await readPhysicalOracle(current.fixture, 'foreign');
    expect(foreign.rows).toBe('512');
    expect(BigInt(foreign.compressedBytes)).toBeGreaterThan(0n);
    const after = await reconcile('foreign-data-excluded');
    expect(after).toEqual(before);
    observations.push({ label: 'foreign-physical-parts', oracle: foreign });
  });

  it('keeps a missing owned required table unavailable instead of inventing zero bytes or cost', async () => {
    const current = ready();
    await current.fixture.perform({ operation: 'rename', missing: true });
    try {
      const snapshot = await readUsage();
      expect(snapshot.hot).toEqual({
        status: 'unavailable',
        reason: 'unavailable',
      });
      expect(snapshot.estimates.hot).toBeNull();
      observations.push({
        label: 'missing-required-table',
        hot: snapshot.hot,
        estimate: null,
      });
    } finally {
      await current.fixture.perform({ operation: 'rename', missing: false });
    }
    await reconcile('required-table-restored');
  });
});
