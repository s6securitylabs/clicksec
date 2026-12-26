import { ClickHouseError } from '@clickhouse/client-common';

import { assertReadOnlySql } from '@/governance/readOnlySql';
import AlertGap from '@/models/alertGap';
import { type AlertTimeBasis } from '@/models/alertHistory';
import {
  arrivalCondition,
  assertWindowClosed,
  chooseTimeBasis,
  findUncheckedLogs,
  latestCheck,
  withArrivalRange,
  withoutLateLogs,
} from '@/tasks/checkAlerts/arrivalTime';
import type { AggregatedAlertHistory } from '@/tasks/checkAlerts/evaluationHistories';
import type { AlertDetails } from '@/tasks/checkAlerts/providers';
import { assertAlertBudgetSql } from '@/tasks/checkAlerts/searchBudget';

const from = new Date('2026-12-24T10:00:00Z');
const to = new Date('2026-12-24T10:05:00Z');
const config = {
  timestampValueExpression: 'TimestampTime',
  dateRange: [from, to],
  select: [{ aggFn: 'count', valueExpression: '' }],
  from: { databaseName: 'default', tableName: 'otel_logs' },
  where: '',
  connection: 'c',
  filters: [{ type: 'sql', condition: 'a = 1' }],
} as unknown as Parameters<typeof withArrivalRange>[0];

const check = (createdAt: Date, timeBasis?: AlertTimeBasis) =>
  ({ createdAt, timeBasis }) as unknown as AggregatedAlertHistory;

function rule(
  source: object,
  previous?: AggregatedAlertHistory,
  extra: object = {},
) {
  return {
    alert: { id: 'rule' },
    taskType: 'saved_search',
    source: {
      kind: 'log',
      from: { databaseName: 'default', tableName: 'otel_logs' },
      ...source,
    },
    previousMap: new Map(previous ? [['rule', previous]] : []),
    ...extra,
  } as unknown as AlertDetails;
}

/** A ClickHouse that gives these answers, in this order. */
function clickhouse(...answers: object[]) {
  const query = jest.fn();
  for (const answer of answers)
    query.mockResolvedValueOnce({ json: async () => ({ data: [answer] }) });
  return { query } as unknown as Parameters<typeof chooseTimeBasis>[1] & {
    query: jest.Mock;
  };
}

describe('which time a rule uses', () => {
  beforeEach(() => jest.spyOn(AlertGap, 'exists').mockResolvedValue(null));
  afterEach(() => jest.restoreAllMocks());
  const ready = { columns: 1, indexes: 1, pruning: 1 };

  it.each([
    ['arrival', ready, 0],
    ['event_index_building', ready, 90_000_000],
    ['event_index_missing', { ...ready, indexes: 0 }, 0],
    ['event_source', { ...ready, columns: 0, indexes: 0 }, 0],
  ])('uses %s for table state %j', async (expected, table, rows) => {
    const client = clickhouse(table, { rows });
    await expect(chooseTimeBasis(rule({}), client, 'c')).resolves.toBe(
      expected,
    );
  });

  it.each([
    ['event_index_building', '158', 'TOO_MANY_ROWS'],
    ['event_unknown', '210', 'NETWORK_ERROR'],
  ])(
    'uses %s when ClickHouse refuses the question with code %s',
    async (expected, code, type) => {
      const client = clickhouse(ready);
      client.query.mockRejectedValueOnce(
        new Error('refused', {
          cause: new ClickHouseError({ message: type, code, type }),
        }),
      );
      await expect(chooseTimeBasis(rule({}), client, 'c')).resolves.toBe(
        expected,
      );
    },
  );

  it('asks only questions that the client of the rules lets through', async () => {
    const client = clickhouse(ready, { rows: 0 });
    await chooseTimeBasis(rule({}), client, 'c');
    expect(client.query).toHaveBeenCalledTimes(2);
    for (const [{ query }] of client.query.mock.calls) {
      expect(() => assertReadOnlySql(query)).not.toThrow();
      expect(() => assertAlertBudgetSql(query)).not.toThrow();
    }
  });

  it('keeps event time where arrival time cannot be used', async () => {
    const client = clickhouse();
    const choose = (details: AlertDetails) =>
      chooseTimeBasis(details, client, 'c');
    await expect(choose(rule({ kind: 'trace' }))).resolves.toBe('event_source');
    await expect(choose(rule({ materializedViews: [{}] }))).resolves.toBe(
      'event_summary_table',
    );
    await expect(
      choose(
        rule({
          from: {
            databaseName: 'default',
            tableName: 'otel_logs',
            clicksecExactRead: {},
          },
        }),
      ),
    ).resolves.toBe('event_repeats_removed');
    await expect(
      choose(rule({}, undefined, { alert: { id: 'rule', correlation: {} } })),
    ).resolves.toBe('event_correlation');
    expect(client.query).not.toHaveBeenCalled();
  });

  it.each([
    ['arrival', ready],
    ['event_index_missing', { ...ready, indexes: 0 }],
    ['event_source', { ...ready, columns: 0, indexes: 0 }],
  ])(
    'after a check by arrival time, uses %s for table state %j',
    async (expected, table) => {
      const client = clickhouse(table);
      await expect(
        chooseTimeBasis(rule({}, check(from, 'arrival')), client, 'c'),
      ).resolves.toBe(expected);
      // How much of the index is built only matters before the first start.
      expect(client.query).toHaveBeenCalledTimes(1);
    },
  );

  it('changes to arrival time only when no missed period is left', async () => {
    jest
      .mocked(AlertGap.exists)
      .mockResolvedValue({ _id: 'gap' } as unknown as null);
    await expect(
      chooseTimeBasis(rule({}), clickhouse(ready, { rows: 0 }), 'c'),
    ).resolves.toBe('event_catching_up');
    await expect(
      chooseTimeBasis(rule({}, check(from, 'arrival')), clickhouse(ready), 'c'),
    ).resolves.toBe('arrival');
  });

  it('stays on arrival time when ClickHouse does not answer', async () => {
    const client = clickhouse();
    client.query.mockRejectedValue(new Error('down'));
    await expect(
      chooseTimeBasis(rule({}, check(from, 'arrival')), client, 'c'),
    ).resolves.toBe('arrival');
  });

  it('uses event time before the first start when ClickHouse does not answer', async () => {
    const client = clickhouse();
    client.query.mockRejectedValue(new Error('down'));
    await expect(chooseTimeBasis(rule({}), client, 'c')).resolves.toBe(
      'event_unknown',
    );
  });

  it('takes the latest check over all groups of this rule only', () => {
    const latest = check(to);
    const previousMap = new Map([
      ['rule', check(from)],
      ['rule||host:a', latest],
      ['other', check(new Date('2027-01-01T00:00:00Z'))],
    ]);
    expect(latestCheck('rule', previousMap)).toBe(latest);
  });
});

describe('the range of a check', () => {
  it('selects by arrival time only, and keeps the filters of the rule', () => {
    const result = withArrivalRange(config, { from, to });
    expect(result.dateRange).toBeUndefined();
    expect(result.filters).toEqual([
      { type: 'sql', condition: 'a = 1' },
      {
        type: 'sql',
        condition:
          '__clicksec_ingest_version >= 1798106400000000000 AND __clicksec_ingest_version < 1798106700000000000',
      },
    ]);
  });

  it('adds what the last check by event time could not see', () => {
    const ranAt = new Date(from.getTime() + 2_000);
    const result = withArrivalRange(config, {
      from,
      to,
      alreadyCounted: { datedBefore: from, ranAt },
    });
    expect(result.filters?.[1]).toEqual({
      type: 'sql',
      condition:
        '__clicksec_ingest_version < 1798106700000000000 AND ((Timestamp >= fromUnixTimestamp64Milli(1798106400000) AND toStartOfFiveMinutes(Timestamp) >= toStartOfFiveMinutes(fromUnixTimestamp64Milli(1798106400000))) OR __clicksec_ingest_version >= 1798106402000000000)',
    });
  });

  it('leaves out only logs that arrived more than an hour after they were written', () => {
    const ranAt = new Date(from.getTime() + 2_000);
    const range = withoutLateLogs({
      from,
      to,
      alreadyCounted: { datedBefore: from, ranAt },
    });
    expect(arrivalCondition(range)).toBe(
      '__clicksec_ingest_version < 1798106700000000000 AND ((Timestamp >= fromUnixTimestamp64Milli(1798106400000) AND toStartOfFiveMinutes(Timestamp) >= toStartOfFiveMinutes(fromUnixTimestamp64Milli(1798106400000))) OR __clicksec_ingest_version >= 1798106402000000000) AND (Timestamp >= fromUnixTimestamp64Milli(1798102800000) AND toStartOfFiveMinutes(Timestamp) >= toStartOfFiveMinutes(fromUnixTimestamp64Milli(1798102800000))) AND Timestamp >= fromUnixTimestamp64Nano(toInt64(__clicksec_ingest_version)) - toIntervalMillisecond(3600000)',
    );
  });

  it('records what a shortened check left out, unless the index shows nothing', async () => {
    const table = { databaseName: 'default', tableName: 'otel_logs' };
    const find = (
      client: ReturnType<typeof clickhouse>,
      range = withoutLateLogs({ from, to }),
    ) => findUncheckedLogs(client, table, 'c', range);
    const unchecked = {
      arrivedFrom: from,
      arrivedTo: to,
      writtenBefore: new Date('2026-12-24T09:05:00Z'),
    };
    const client = clickhouse({ rows: '8192' });
    await expect(find(client)).resolves.toEqual(unchecked);
    const { query } = client.query.mock.calls[0][0];
    expect(() => assertReadOnlySql(query)).not.toThrow();
    expect(() => assertAlertBudgetSql(query)).not.toThrow();
    expect(query).toContain(
      '(Timestamp < fromUnixTimestamp64Milli(1798103100000) AND toStartOfFiveMinutes(Timestamp) <= toStartOfFiveMinutes(fromUnixTimestamp64Milli(1798103100000)))',
    );
    await expect(find(clickhouse({ rows: '0' }))).resolves.toBeUndefined();

    const silent = clickhouse();
    silent.query.mockRejectedValue(new Error('no answer'));
    await expect(find(silent)).resolves.toEqual(unchecked);

    // At a change-over the old check covered what had arrived before it ran.
    const ranAt = new Date(from.getTime() + 2_000);
    const alreadyCounted = { datedBefore: from, ranAt };
    await expect(
      find(
        clickhouse({ rows: '8192' }),
        withoutLateLogs({ from, to, alreadyCounted }),
      ),
    ).resolves.toEqual({ ...unchecked, arrivedFrom: ranAt });
  });

  it('is refused while the clock of ClickHouse has not passed its end', async () => {
    const at = (ms: number) =>
      assertWindowClosed(clickhouse({ now: to.getTime() + ms }), 'c', to);
    await expect(at(10_000)).resolves.toBeUndefined();
    await expect(at(9_999)).rejects.toThrow('clock');
    await expect(at(Number.NaN)).rejects.toThrow('clock');
  });
});
