import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import { DisplayType, MetricsDataType } from '@hyperdx/common-utils/dist/types';

import { queryCorrelationCounts } from '@/tasks/checkAlerts/correlationRead';
import { AlertBudgetClickhouseClient } from '@/tasks/checkAlerts/searchBudget';
const native = jest.fn();
class Probe extends AlertBudgetClickhouseClient {
  constructor() {
    super({});
    this.client = { query: native, close: jest.fn() } as any;
  }
}
beforeEach(() => {
  native.mockReset();
  native.mockResolvedValue({
    json: async () => ({
      data: [{ value: 1 }],
      meta: [{ name: 'value', type: 'UInt64' }],
    }),
  });
});
it.each([
  [
    'raw SQL',
    {
      configType: 'sql',
      displayType: DisplayType.Line,
      connection: 'synthetic',
      sqlTemplate: 'SELECT 1 AS value',
    },
  ],
  [
    'log count',
    {
      displayType: DisplayType.Number,
      source: 'log',
      connection: 'synthetic',
      from: { databaseName: 'synthetic', tableName: 'logs' },
      timestampValueExpression: 'Timestamp',
      select: [{ aggFn: 'count', valueExpression: '' }],
    },
  ],
  [
    'trace count',
    {
      displayType: DisplayType.Number,
      source: 'trace',
      connection: 'synthetic',
      from: { databaseName: 'synthetic', tableName: 'traces' },
      timestampValueExpression: 'Timestamp',
      select: [{ aggFn: 'count', valueExpression: '' }],
    },
  ],
  [
    'metric gauge',
    {
      displayType: DisplayType.Line,
      connection: 'synthetic',
      metricTables: { gauge: 'gauges' },
      from: { databaseName: 'synthetic', tableName: '' },
      select: [
        {
          aggFn: 'max',
          valueExpression: 'Value',
          metricName: 'test.metric',
          metricType: MetricsDataType.Gauge,
        },
      ],
      timestampValueExpression: 'TimeUnix',
      where: '',
      dateRange: [new Date('2026-10-30'), new Date('2026-10-31')],
      granularity: '1 minute',
    },
  ],
])('renders %s through the budget client', async (_name, config) => {
  const c = new Probe();
  await c.queryChartConfig({
    config: config as any,
    metadata: getMetadata(c),
    querySettings: undefined,
  });
  expect(native).toHaveBeenCalled();
  for (const call of native.mock.calls)
    expect(call[0].clickhouse_settings).toMatchObject({
      max_rows_to_read: '1000000',
      max_bytes_to_read: '536870912',
      max_threads: 2,
      read_overflow_mode: 'throw',
    });
});

it('bounds every split metric query, not just the outer chart', async () => {
  const c = new Probe();
  await c.queryChartConfig({
    config: {
      displayType: DisplayType.Line,
      connection: 'synthetic',
      metricTables: { gauge: 'gauges' },
      from: { databaseName: 'synthetic', tableName: '' },
      select: [
        {
          aggFn: 'max',
          valueExpression: 'Value',
          metricName: 'test.a',
          metricType: MetricsDataType.Gauge,
        },
        {
          aggFn: 'max',
          valueExpression: 'Value',
          metricName: 'test.b',
          metricType: MetricsDataType.Gauge,
        },
      ],
      timestampValueExpression: 'TimeUnix',
      where: '',
      dateRange: [new Date('2026-10-30'), new Date('2026-10-31')],
      granularity: '1 minute',
    } as any,
    metadata: getMetadata(c),
    querySettings: undefined,
  });
  const queries = native.mock.calls.filter(call =>
    Object.values(call[0].query_params ?? {}).includes('gauges'),
  );
  expect(queries).toHaveLength(2);
  queries.forEach(call =>
    expect(call[0].clickhouse_settings).toMatchObject({
      max_threads: 2,
      max_rows_to_read: '1000000',
    }),
  );
});
it('rejects source-provided settings after real builder rendering', async () => {
  const c = new Probe();
  await expect(
    c.queryChartConfig({
      config: {
        displayType: DisplayType.Number,
        connection: 'synthetic',
        from: { databaseName: 'synthetic', tableName: 'logs' },
        select: [{ aggFn: 'count', valueExpression: '' }],
      } as any,
      metadata: getMetadata(c),
      querySettings: [{ setting: 'max_rows_to_read', value: '0' }],
    }),
  ).rejects.toThrow('Alert search budget');
  expect(
    native.mock.calls.filter(call =>
      call[0].query.includes('FROM synthetic.logs'),
    ),
  ).toHaveLength(0);
});
it('both correlation stages use the same budget transport', async () => {
  const c = new Probe();
  native.mockResolvedValue({ json: async () => ({ data: [], meta: [] }) });
  await queryCorrelationCounts({
    teamId: '507f1f77bcf86cd799439011',
    source: {
      id: 's',
      kind: 'log',
      from: {
        databaseName: 'synthetic',
        tableName: 'otel_logs',
        clicksecExactRead: 'event-id-v1',
      },
      timestampValueExpression: 'Timestamp',
    } as any,
    savedSearch: { select: 'Body', where: '1', whereLanguage: 'sql' } as any,
    correlation: {
      shape: 'same-entity-window.v1',
      withinMinutes: 5,
      entityExpression: 'Body',
      secondWhere: '1',
      secondWhereLanguage: 'sql',
    },
    dateRange: [
      new Date('2026-10-31T00:00:00Z'),
      new Date('2026-10-31T00:01:00Z'),
    ],
    intervalMinutes: 1,
    client: c,
    connectionId: 'synthetic',
  });
  const queries = native.mock.calls.filter(call =>
    call[0].query.includes('eventId'),
  );
  expect(queries).toHaveLength(2);
  queries.forEach(call =>
    expect(call[0].clickhouse_settings).toMatchObject({
      max_threads: 2,
      max_rows_to_read: '1000000',
    }),
  );
});
