import type { CorrelationReadInput } from '@/tasks/checkAlerts/correlationRead';
import { queryCorrelationCounts } from '@/tasks/checkAlerts/correlationRead';

jest.mock('@hyperdx/common-utils/dist/core/metadata', () => ({
  getMetadata: jest.fn(() => ({})),
}));
jest.mock('@hyperdx/common-utils/dist/core/searchChartConfig', () => ({
  buildSearchChartConfig: jest.fn((_source, input) => ({ ...input })),
}));
jest.mock('@/tasks/checkAlerts/savedSearchAliases', () => ({
  computeAliasWithClauses: jest.fn(async () => undefined),
}));
jest.mock('@/utils/instrumentation', () => ({
  getCounter: jest.fn(() => ({ add: jest.fn() })),
  setBusinessContext: jest.fn(),
}));
jest.retryTimes(0);

const minute = 60_000;
const origin = Date.parse('2026-10-08T10:10:00Z');
const row = (id: string, at: number) => ({
  eventId: id,
  contentHash: 'a'.repeat(64),
  entity: 'alice',
  timestampNanos: String(BigInt(at) * 1_000_000n),
  identityVersion: 'clicksec.event-id.v1',
});
const setup = (
  shape: 'same-entity-window.v1' | 'ordered-pair.v1',
  first: ReturnType<typeof row>[],
  second: ReturnType<typeof row>[],
) => {
  const queryChartConfig = jest.fn(
    async ({
      config,
    }: {
      config: { where: string; dateRange: [Date, Date] };
    }) => ({
      data: (config.where === 'first' ? first : second).filter(event => {
        const at = BigInt(event.timestampNanos);
        return (
          at >= BigInt(config.dateRange[0].getTime()) * 1_000_000n &&
          at < BigInt(config.dateRange[1].getTime()) * 1_000_000n
        );
      }),
    }),
  );
  const input: CorrelationReadInput = {
    teamId: '507f1f77bcf86cd799439011',
    source: {
      id: 'source',
      kind: 'log',
      from: {
        databaseName: 'default',
        tableName: 'otel_logs',
        clicksecExactRead: 'event-id-v1',
      },
      timestampValueExpression: 'Timestamp',
    } as CorrelationReadInput['source'],
    savedSearch: {
      select: 'Body',
      where: 'first',
      whereLanguage: 'sql',
    } as CorrelationReadInput['savedSearch'],
    correlation: {
      shape,
      withinMinutes: 5,
      entityExpression: 'user.id',
      secondWhere: 'second',
      secondWhereLanguage: 'sql',
    },
    dateRange: [new Date(origin), new Date(origin + minute)],
    intervalMinutes: 1,
    client: { queryChartConfig } as unknown as CorrelationReadInput['client'],
    connectionId: 'connection',
    knownEntities: ['alice'],
  };
  return { input, queryChartConfig };
};

describe('bounded unordered correlation reader', () => {
  it('reads the earlier second stage from bounded lookback and counts its later first completion', async () => {
    const { input, queryChartConfig } = setup(
      'same-entity-window.v1',
      [row('first', origin + 1_000)],
      [row('second', origin - 1_000)],
    );
    const result = await queryCorrelationCounts(input);
    expect(
      queryChartConfig.mock.calls[1]![0].config.dateRange[0].getTime(),
    ).toBe(origin - 5 * minute);
    expect(result.data).toEqual([
      { ts: new Date(origin).toISOString(), entity: 'alice', value: 1 },
    ]);
  });
  it('keeps sufficient first-stage history to prevent recounting an already completed earlier pair', async () => {
    const { input, queryChartConfig } = setup(
      'same-entity-window.v1',
      [row('old-first', origin - 8 * minute), row('new-first', origin + 1_000)],
      [row('second', origin - 4 * minute)],
    );
    const result = await queryCorrelationCounts(input);
    expect(
      queryChartConfig.mock.calls[0]![0].config.dateRange[0].getTime(),
    ).toBe(origin - 10 * minute);
    expect(result.data).toEqual([
      { ts: new Date(origin).toISOString(), entity: 'alice', value: 0 },
    ]);
  });
  it('preserves ordered second-stage current-window reads and existing first-stage lookback', async () => {
    const { input, queryChartConfig } = setup(
      'ordered-pair.v1',
      [row('first', origin - 1_000)],
      [row('second', origin + 1_000)],
    );
    const result = await queryCorrelationCounts(input);
    expect(
      queryChartConfig.mock.calls[0]![0].config.dateRange[0].getTime(),
    ).toBe(origin - 5 * minute);
    expect(
      queryChartConfig.mock.calls[1]![0].config.dateRange[0].getTime(),
    ).toBe(origin);
    expect(result.data).toEqual([
      { ts: new Date(origin).toISOString(), entity: 'alice', value: 1 },
    ]);
  });
});
