import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import { DisplayType, MetricsDataType } from '@hyperdx/common-utils/dist/types';
import { createServer, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';

import { AlertBudgetClickhouseClient } from '@/tasks/checkAlerts/searchBudget';

/** A small server in the place of ClickHouse, so that the real client runs. */
let server: Server;
let host: string;
let answer: (sql: string, response: ServerResponse) => void;
let now = 0;
let most = 0;
let asked: string[] = [];

const reply = (response: ServerResponse, data: unknown[], status = 200) => {
  response.statusCode = status;
  response.end(JSON.stringify({ meta: [], data, rows: data.length }));
};

beforeAll(async () => {
  server = createServer((request, response) => {
    most = Math.max(most, ++now);
    response.on('close', () => now--);
    const sent: Buffer[] = [];
    request.on('data', part => sent.push(part));
    request.on('end', () => {
      // Values can come in the address instead of the body.
      const sql = Buffer.concat(sent).toString() + (request.url ?? '');
      asked.push(sql);
      answer(sql, response);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- it listens on a port
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});
beforeEach(() => {
  most = 0;
  asked = [];
});

const client = (requestTimeout?: number) =>
  new AlertBudgetClickhouseClient({ host, requestTimeout });

/** The search of a rule with a plain field filter, built as a check does it. */
const search = (rules: AlertBudgetClickhouseClient, service: string) =>
  rules.queryChartConfig({
    config: {
      connection: 'queue-test',
      displayType: DisplayType.Line,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      select: [{ aggFn: 'count', aggCondition: '', valueExpression: '' }],
      where: `ServiceName:"${service}"`,
      whereLanguage: 'lucene',
      timestampValueExpression: 'Timestamp',
      implicitColumnExpression: 'Body',
      granularity: '1 minute',
      dateRange: [new Date(1_800_000_000_000), new Date(1_800_000_060_000)],
    },
    metadata: getMetadata(rules),
    querySettings: undefined,
  });

it('searches for four rules while one of them still asks about the table', async () => {
  answer = (sql, response) => {
    // The questions about the table take longer than building the search.
    const slow = /table_engines|data_skipping_indices|version\(\)/.test(sql);
    const data = sql.includes('DESCRIBE')
      ? ['Timestamp', 'ServiceName', 'Body'].map(name => ({
          name,
          type: name === 'Timestamp' ? 'DateTime64(9)' : 'String',
        }))
      : [];
    setTimeout(() => reply(response, data), slow ? 150 : 20);
  };
  const rules = client();
  const results = await Promise.allSettled(
    ['a', 'b', 'c', 'd'].map(service => search(rules, service)),
  );
  expect(
    results.map(r => (r.status === 'rejected' ? `${r.reason}` : 'searched')),
  ).toEqual(['searched', 'searched', 'searched', 'searched']);
  expect(asked.filter(sql => sql.includes('__hdx_time_bucket'))).toHaveLength(
    4,
  );
  expect(most).toBe(4);
  await rules.close();
});

it('runs all series of metric rules, more than there are places', async () => {
  answer = (sql, response) =>
    setTimeout(
      () =>
        reply(
          response,
          sql.includes('DESCRIBE') ? [{ name: 'Value', type: 'Float64' }] : [],
        ),
      20,
    );
  const rules = client();
  const series = (rule: string) =>
    ['one', 'two', 'three', 'four', 'five'].map(name => ({
      aggFn: 'avg' as const,
      aggCondition: '',
      valueExpression: 'Value',
      metricName: `${rule}.${name}`,
      metricType: MetricsDataType.Gauge,
    }));
  const results = await Promise.allSettled(
    ['a', 'b', 'c', 'd'].map(rule =>
      rules.queryChartConfig({
        config: {
          connection: 'metric-test',
          displayType: DisplayType.Line,
          from: { databaseName: 'default', tableName: '' },
          metricTables: {
            gauge: 'otel_metrics_gauge',
            histogram: '',
            sum: '',
            summary: '',
            'exponential histogram': '',
          },
          select: series(rule),
          where: '',
          timestampValueExpression: 'TimeUnix',
          granularity: '1 minute',
          dateRange: [new Date(1_800_000_000_000), new Date(1_800_000_060_000)],
        },
        metadata: getMetadata(rules),
        querySettings: undefined,
      }),
    ),
  );
  expect(
    results.map(r => (r.status === 'rejected' ? `${r.reason}` : 'searched')),
  ).toEqual(['searched', 'searched', 'searched', 'searched']);
  for (const rule of ['a', 'b', 'c', 'd'])
    for (const { metricName } of series(rule))
      expect(asked.filter(sql => sql.includes(metricName))).toHaveLength(1);
  expect(most).toBe(4);
  await rules.close();
});

it.each([
  ['an error of ClickHouse', 'error'],
  ['a timeout', 'timeout'],
  ['a stopped search', 'stop'],
  ['a client that closes', 'close'],
] as const)('gives all places back after %s', async (_, how) => {
  // Four queries hold the places, and four more wait for one.
  const arrived = new Promise<void>(resolve => {
    answer = (sql, response) => {
      if (how === 'error') reply(response, [], 500);
      if (asked.length === 4) resolve();
    };
  });
  const closing = client(how === 'timeout' ? 300 : undefined);
  const stop = new AbortController();
  const all = Promise.allSettled(
    Array.from({ length: 8 }, (_, n) =>
      closing.query({
        query: `SELECT ${n}`,
        abort_signal: how === 'stop' ? stop.signal : undefined,
      }),
    ),
  );
  await arrived;
  if (how === 'stop') stop.abort();
  // The queries that waited start on the closed client, and must end as well.
  if (how === 'close') {
    answer = (_sql, response) => response.destroy();
    await closing.close();
  }
  expect((await all).map(r => r.status)).toEqual(Array(8).fill('rejected'));

  // Eight new ones get through, and four of them at the same time.
  most = 0;
  answer = (_sql, response) => setTimeout(() => reply(response, []), 50);
  const after = client(1000);
  await Promise.all(
    Array.from({ length: 8 }, (_, n) => after.query({ query: `SELECT 1${n}` })),
  );
  expect(most).toBe(4);
  await after.close();
});
