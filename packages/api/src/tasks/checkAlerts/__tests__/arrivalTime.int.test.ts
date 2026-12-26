import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import * as config from '@/config';
import { createTeam } from '@/controllers/team';
import {
  bulkInsertData,
  getServer,
  getTestFixtureClickHouseClient,
} from '@/fixtures';
import Alert, { AlertSource, AlertThresholdType } from '@/models/alert';
import AlertGap from '@/models/alertGap';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import DetectionExecution from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import { getPreviousAlertHistories, processAlert } from '@/tasks/checkAlerts';
import {
  findUncheckedLogs,
  withoutLateLogs,
} from '@/tasks/checkAlerts/arrivalTime';
import { workOnGap } from '@/tasks/checkAlerts/catchUp/work';
import {
  type AlertDetails,
  type AlertProvider,
  AlertTaskType,
  loadProvider,
} from '@/tasks/checkAlerts/providers';
import * as templates from '@/tasks/checkAlerts/template';
import { createTestWebhook, type TestWebhook } from '@/testSupport/webhooks';

const MINUTE = 60_000;
/** A table of its own, because one test takes the index away. */
const TABLE = 'otel_logs_by_arrival';
const ADD_INDEX = `ALTER TABLE default.${TABLE} ADD INDEX IF NOT EXISTS idx_clicksec_arrival __clicksec_ingest_version TYPE minmax GRANULARITY 1`;
const DROP_TABLE = `DROP TABLE IF EXISTS default.${TABLE} SYNC`;
type Log = { body: string; written: number; arrived: number };

// Every log is stored just before the first check that starts after it
// arrived, so the checks see the table as it was at their time.
describe('alert rules count each log once, whenever it arrives', () => {
  const server = getServer();
  let provider: AlertProvider;
  let client: ClickhouseClient;
  let connection: InstanceType<typeof Connection>;
  let source: InstanceType<typeof Source>;
  let team: Awaited<ReturnType<typeof createTeam>>;
  // A full minute about an hour ago: ClickHouse compares it with its clock.
  let start: number;

  beforeAll(async () => {
    await server.start();
    provider = await loadProvider();
  });
  beforeEach(async () => {
    const fixture = await getTestFixtureClickHouseClient();
    for (const query of [
      DROP_TABLE,
      `CREATE TABLE default.${TABLE} AS default.otel_logs`,
      ADD_INDEX,
    ])
      await fixture.command({ query });
    start = Math.floor(Date.now() / MINUTE) * MINUTE - 60 * MINUTE;
    team = await createTeam({ name: 'Arrival time' });
    connection = await Connection.create({
      team: team._id,
      name: 'ClickHouse',
      host: config.CLICKHOUSE_HOST,
      username: config.CLICKHOUSE_USER,
      password: config.CLICKHOUSE_PASSWORD,
    });
    source = await Source.create({
      kind: 'log',
      team: team._id,
      from: { databaseName: 'default', tableName: TABLE },
      timestampValueExpression: 'Timestamp',
      connection: connection.id,
      name: 'Logs',
    });
    client = await provider.getClickHouseClient(connection, 10_000);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await server.clearDBs();
  });
  afterAll(async () => {
    const fixture = await getTestFixtureClickHouseClient();
    await fixture.command({ query: DROP_TABLE });
    await server.stop();
  });

  const rule = async (
    word: string,
    interval: '1m' | '5m' = '1m',
    webhook?: TestWebhook,
  ) => {
    const savedSearch = await new SavedSearch({
      team: team._id,
      name: word,
      select: 'Body',
      where: `Body LIKE '${word}%'`,
      whereLanguage: 'sql',
      orderBy: 'Timestamp',
      source: source.id,
      tags: [],
    }).save();
    const alert = await Alert.create({
      team: team._id,
      name: word,
      source: AlertSource.SAVED_SEARCH,
      savedSearch: savedSearch._id,
      interval,
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      channel: webhook
        ? { type: 'webhook', webhookId: webhook.id }
        : { type: null },
    });
    return { alert, savedSearch };
  };
  type Rule = Awaited<ReturnType<typeof rule>>;

  const detailsOf = async (
    { alert, savedSearch }: Rule,
    at: Date,
  ): Promise<AlertDetails> => ({
    alert: (await Alert.findById(alert._id))!,
    source: source.toObject({ virtuals: true }),
    savedSearch,
    taskType: AlertTaskType.SAVED_SEARCH,
    previousMap: await getPreviousAlertHistories([alert.id], at),
  });
  const check = async (item: Rule, now: number) => {
    const at = new Date(now);
    const details = await detailsOf(item, at);
    await processAlert(
      at,
      details,
      client,
      connection.id,
      provider,
      await provider.getWebhooks(team.id),
    );
  };
  /** Give each missed period of a rule one turn, and return the periods. */
  const catchUp = async (item: Rule, now: number) => {
    const at = new Date(now);
    const gaps = await AlertGap.find({ alert: item.alert._id })
      .sort({ from: 1 })
      .lean();
    for (const gap of gaps)
      await workOnGap(
        {
          now: at,
          details: await detailsOf(item, at),
          clickhouseClient: client,
          connectionId: connection.id,
          alertProvider: provider,
          teamWebhooksById: await provider.getWebhooks(team.id),
        },
        gap,
        { abortSignal: AbortSignal.timeout(10_000), cutShort: false },
      );
    return gaps.map(({ from, to }) => ({ from, to }));
  };
  const store = (logs: Log[]) =>
    bulkInsertData(
      `default.${TABLE}`,
      logs.map(({ body, written, arrived }) => ({
        Timestamp: new Date(written),
        Body: body,
        __clicksec_ingest_version: `${arrived}000000`,
      })),
    );
  /** Store each log on time and check every rule at each full minute. */
  const run = async (
    rules: Rule[],
    logs: Log[],
    from: number,
    minutes: number,
    checkAll: (now: number) => Promise<unknown> = now =>
      Promise.all(rules.map(item => check(item, now))),
  ) => {
    let pending = logs;
    for (let i = 0; i < minutes; i++) {
      const now = from + i * MINUTE + 1000;
      const ready = pending.filter(({ arrived }) => arrived < now);
      pending = pending.filter(({ arrived }) => arrived >= now);
      if (ready.length) await store(ready);
      await checkAll(now);
    }
    expect(pending).toEqual([]);
  };
  const histories = ({ alert }: Rule) =>
    AlertHistory.find({ alert: alert._id }).sort({ createdAt: 1 }).lean();
  const counted = async (item: Rule) =>
    (await histories(item))
      .flatMap(({ lastValues }) => lastValues)
      .reduce((sum, { count }) => sum + count, 0);
  /** Two logs a second that arrive up to 3 seconds after they are written. */
  const steady = (minutes: number): Log[] =>
    Array.from({ length: minutes * 120 }, (_, i) => ({
      body: `TICK ${i}`,
      written: start + i * 500,
      arrived: start + i * 500 + ((i * 7) % 31) * 100,
    }));

  const withoutIndex = async (work: () => Promise<unknown>) => {
    const fixture = await getTestFixtureClickHouseClient();
    const table = `ALTER TABLE default.${TABLE}`;
    await fixture.command({
      query: `${table} DROP INDEX idx_clicksec_arrival`,
    });
    try {
      await work();
    } finally {
      await fixture.command({ query: ADD_INDEX });
      await fixture.command({
        query: `${table} MATERIALIZE INDEX idx_clicksec_arrival SETTINGS mutations_sync = 2`,
      });
    }
  };
  /** Use a client whose searches may read this much. */
  const limitSearches = async (limits: Record<string, string>) => {
    jest.replaceProperty(process, 'env', { ...process.env, ...limits });
    client = await provider.getClickHouseClient(connection, 10_000);
  };
  /**
   * Store logs that were written evenly over one day, two to three days ago.
   * Like the merges of ClickHouse, put them in order with what is there.
   */
  const storeOldDay = async (count: number, arrived?: number) => {
    const fixture = await getTestFixtureClickHouseClient();
    const step = Math.floor((24 * 60 * MINUTE) / count);
    const written = `${start - 3 * 24 * 60 * MINUTE} + number * ${step}`;
    await fixture.command({
      query: `INSERT INTO default.${TABLE} (Timestamp, Body, __clicksec_ingest_version) SELECT fromUnixTimestamp64Milli(toInt64(${written})), 'OLD', toUInt64(${arrived ?? written}) * 1000000 FROM numbers(${count})`,
      // The text indexes of one large block can take more memory than the test
      // database has.
      clickhouse_settings: {
        max_threads: 1,
        max_block_size: '50000',
        min_insert_block_size_rows: '50000',
        min_insert_block_size_bytes: '0',
      },
    });
    await fixture.command({ query: `OPTIMIZE TABLE default.${TABLE} FINAL` });
  };

  it('counts prompt logs, one 3 minutes late and one 2 hours late exactly once', async () => {
    const [tick, late, later] = [
      await rule('TICK'),
      await rule('LATE3'),
      await rule('LATE120'),
    ];
    const logs = [
      ...steady(22),
      {
        body: 'LATE3',
        written: start + 5 * MINUTE,
        arrived: start + 8 * MINUTE,
      },
      {
        body: 'LATE120',
        written: start + 12.5 * MINUTE - 120 * MINUTE,
        arrived: start + 12.5 * MINUTE,
      },
    ];
    await run([tick, late, later], logs, start + MINUTE, 26);
    expect({
      tick: await counted(tick),
      late: await counted(late),
      later: await counted(later),
    }).toEqual({ tick: 22 * 120, late: 1, later: 1 });
    // About 80 checks, which take longer than usual on a busy machine.
  }, 120_000);

  it('shows when the logs of a finding were written and when they arrived', async () => {
    const webhook = await createTestWebhook({
      team: team._id,
      name: 'Never called',
      service: 'generic',
      url: 'https://alerts.example.invalid/',
    });
    const item = await rule('LATE120', '1m', webhook);
    const written = start - 120 * MINUTE;
    const message = jest.spyOn(templates, 'renderAlertTemplate');
    await run(
      [item],
      [{ body: 'LATE120', written, arrived: start + 90_000 }],
      start + MINUTE,
      5,
    );
    const [finding] = (await histories(item)).filter(
      ({ state }) => state === 'ALERT',
    );
    expect(finding).toMatchObject({
      timeBasis: 'arrival',
      createdAt: new Date(start + 2 * MINUTE),
      lastValues: [{ startTime: new Date(start + MINUTE), count: 1 }],
      eventTimes: { first: new Date(written), last: new Date(written) },
    });

    // The message shows the late log, and its link reaches back to it.
    const alarm = message.mock.calls.findIndex(
      ([{ state }]) => state === 'ALERT',
    );
    const body = await message.mock.results[alarm].value;
    expect(body).toContain('"LATE120"');
    expect(body).toContain('These logs arrived in this time range.');
    const link = new URL(
      templates.buildAlertMessageTemplateHdxLink(
        provider,
        message.mock.calls[alarm][0].view,
      ),
    );
    expect(Number(link.searchParams.get('from'))).toBe(written);
    expect(Number(link.searchParams.get('to'))).toBe(start + 2 * MINUTE);
  });

  it('counts once with two evaluators at the same time', async () => {
    const item = await rule('TICK');
    await run([item], steady(5), start + MINUTE, 8, now =>
      Promise.all([check(item, now), check(item, now), check(item, now)]),
    );
    expect(await counted(item)).toBe(5 * 120);
  });

  it('counts once after a restart in the middle of a check', async () => {
    const item = await rule('TICK');
    await run([item], steady(8), start + MINUTE, 11, async now => {
      if (now !== start + 4 * MINUTE + 1000) {
        // The lease of a worker that is gone runs out.
        await DetectionExecutionLease.updateMany(
          {},
          { $set: { until: new Date(0) } },
        );
        return check(item, now);
      }
      // The worker stops while ClickHouse is still counting.
      const query = jest
        .spyOn(client, 'queryChartConfig')
        .mockReturnValue(new Promise(() => {}));
      void check(item, now);
      while (query.mock.calls.length === 0)
        await new Promise(resolve => setTimeout(resolve, 20));
      query.mockRestore();
    });
    expect(await DetectionExecution.countDocuments({ status: 'failed' })).toBe(
      1,
    );
    expect(await counted(item)).toBe(8 * 120);
  });

  it('counts a log whose insert ends after the window closed', async () => {
    const item = await rule('SLOW');
    await check(item, start + MINUTE + 1000);
    await check(item, start + 2 * MINUTE + 1000);
    // The insert began 1 second before the window ended and took 40 seconds.
    await store([
      {
        body: 'SLOW',
        written: start + 2 * MINUTE - 2000,
        arrived: start + 2 * MINUTE - 1000,
      },
    ]);
    for (const minute of [3, 4, 5])
      await check(item, start + minute * MINUTE + 1000);
    expect(await counted(item)).toBe(1);
  });

  it('goes on when many old logs arrive together, and records what it left out', async () => {
    await limitSearches({ ALERT_SEARCH_MAX_ROWS: '100000' });
    await storeOldDay(400_000);
    const [tick, late] = [await rule('TICK'), await rule('LATE40')];
    const arrived = start + 4.5 * MINUTE;
    const logs = [
      ...steady(12),
      { body: 'LATE40', written: arrived - 40 * MINUTE, arrived },
    ];
    await run([tick, late], logs, start + MINUTE, 16, async now => {
      if (now === start + 5 * MINUTE + 1000) await storeOldDay(5_000, arrived);
      await Promise.all([check(tick, now), check(late, now)]);
    });
    for (const item of [tick, late]) {
      const rows = await histories(item);
      expect(
        rows.map(({ state, createdAt, uncheckedLogs }) => ({
          state,
          minute: (createdAt.getTime() - start) / MINUTE,
          uncheckedLogs,
        })),
      ).toEqual(
        rows.map(({ state }, i) => ({
          state: state === 'ALERT' ? 'ALERT' : 'OK',
          minute: i,
          // The old logs arrived in the window that ends at minute 5. Their
          // blocks also reach over the window before, which is checked after
          // they arrived.
          uncheckedLogs:
            i === 4 || i === 5
              ? {
                  arrivedFrom: new Date(start + (i - 1) * MINUTE),
                  arrivedTo: new Date(start + i * MINUTE),
                  writtenBefore: new Date(start + (i - 60) * MINUTE),
                }
              : undefined,
        })),
      );
      expect(rows).toHaveLength(16);
    }
    expect({ tick: await counted(tick), late: await counted(late) }).toEqual({
      tick: 12 * 120,
      late: 1,
    });
  }, 120_000);

  it.each([
    ['says so when old logs arrived', true],
    ['says nothing when only new logs arrived', false],
  ])(
    'looks for logs that a shortened check left out, and %s',
    async (_, old) => {
      // Old logs that arrived when they were written do not count.
      await storeOldDay(50_000);
      const [from, to] = [new Date(start), new Date(start + 5 * MINUTE)];
      if (old) await storeOldDay(1_000, start + 2 * MINUTE);
      await store(steady(5));
      const range = withoutLateLogs({ from, to });
      await expect(
        findUncheckedLogs(client, source.from, connection.id, range),
      ).resolves.toEqual(
        old
          ? {
              arrivedFrom: from,
              arrivedTo: to,
              writtenBefore: new Date(start - 55 * MINUTE),
            }
          : undefined,
      );
    },
  );

  it('does not leave out old logs after a time-out', async () => {
    await limitSearches({ ALERT_SEARCH_MAX_SECONDS: '1' });
    const item = await rule('TICK');
    item.savedSearch.where = `Body LIKE 'TICK%' AND sleepEachRow(0.015) = 0`;
    await item.savedSearch.save();
    await store(steady(1));
    const query = jest.spyOn(client, 'queryChartConfig');
    await check(item, start + 2 * MINUTE + 1000);
    expect(query).toHaveBeenCalledTimes(1);
    const alert = await Alert.findById(item.alert._id);
    expect(alert?.executionErrors).toEqual([
      expect.objectContaining({ type: 'QUERY_TIMEOUT' }),
    ]);
    expect(await histories(item)).toEqual([
      expect.objectContaining({ state: 'ERROR' }),
    ]);
  });

  it.each([
    ['', false],
    [' while many old logs arrive together', true],
  ])(
    'loses and repeats nothing when a running rule changes to arrival time%s',
    async (_, withOldLogs) => {
      if (withOldLogs) {
        await limitSearches({ ALERT_SEARCH_MAX_ROWS: '100000' });
        await storeOldDay(400_000);
      }
      const item = await rule('TICK');
      const early = steady(12).filter(
        ({ arrived }) => arrived < start + 361_000,
      );
      // Up to minute 6 the index is missing, so the rule uses event time.
      await withoutIndex(() => run([item], early, start + MINUTE, 6));
      const last = (await histories(item)).at(-1)!;
      expect(last).toMatchObject({
        timeBasis: 'event_index_missing',
        createdAt: new Date(start + 6 * MINUTE),
      });
      // The release before did not record which time it used.
      await AlertHistory.updateMany({}, { $unset: { timeBasis: 1 } });
      // These checks ran in simulated time, one second after the minute.
      await DetectionExecution.collection.updateOne(
        { alert: item.alert._id, windowStart: last.createdAt },
        { $set: { createdAt: new Date(start + 361_000) } },
      );
      const missedBefore = early.length - (await counted(item));

      const rest = steady(12).filter(
        ({ arrived }) => arrived >= start + 361_000,
      );
      if (withOldLogs) await storeOldDay(5_000, start + 390_000);
      await run([item], rest, start + 7 * MINUTE, 8);
      const after = await histories(item);
      expect(after.at(-1)?.timeBasis).toBe('arrival');
      expect(after.filter(({ state }) => state === 'ERROR')).toEqual([]);
      expect(after.flatMap(({ uncheckedLogs }) => uncheckedLogs ?? [])).toEqual(
        withOldLogs
          ? [
              {
                // The last check by event time ran at this moment.
                arrivedFrom: new Date(start + 361_000),
                arrivedTo: new Date(start + 7 * MINUTE),
                writtenBefore: new Date(start - 53 * MINUTE),
              },
            ]
          : [],
      );
      // The old way had already lost some logs that arrived after their window.
      // Those in flight at its last check are not lost any more.
      const inFlight = rest.filter(({ written }) => written < start + 360_000);
      expect(inFlight.length).toBeGreaterThan(0);
      const total = await counted(item);
      const waiting = early.filter(
        ({ written }) => written >= start + 360_000,
      ).length;
      expect(total).toBe(12 * 120 - (missedBefore - waiting));
    },
  );

  it('goes back to event time when the index or the column is gone', async () => {
    const item = await rule('TICK');
    const logs = steady(12);
    const before = logs.filter(({ arrived }) => arrived < start + 361_000);
    await run([item], before, start + MINUTE, 6);
    expect((await histories(item)).at(-1)?.timeBasis).toBe('arrival');

    // ClickHouse does not answer: the check fails and nothing is recorded.
    const answered = (await histories(item)).length;
    const working = client;
    client = await provider.getClickHouseClient(
      Object.assign(new Connection(connection.toObject()), {
        host: 'http://127.0.0.1:9',
      }),
      2_000,
    );
    await check(item, start + 7 * MINUTE + 1000);
    client = working;
    const rows = await histories(item);
    expect(rows.filter(({ state }) => state !== 'ERROR')).toHaveLength(
      answered,
    );
    expect((await Alert.findById(item.alert._id))?.executionErrors).not.toEqual(
      [],
    );

    const fixture = await getTestFixtureClickHouseClient();
    const rest = logs.filter(({ arrived }) => arrived >= start + 361_000);
    await withoutIndex(async () => {
      await run([item], rest, start + 7 * MINUTE, 7);
      expect((await histories(item)).at(-1)?.timeBasis).toBe(
        'event_index_missing',
      );
      // The minute of the failed check is made up for afterwards. By arrival
      // time that was the one before the newest, which had only just ended.
      expect(await catchUp(item, start + 13 * MINUTE + 1000)).toEqual([
        {
          from: new Date(start + 5 * MINUTE),
          to: new Date(start + 6 * MINUTE),
        },
      ]);
    });
    // Nothing is counted twice. Event time misses the logs that arrive after
    // the window in which they were written, as it did before.
    const total = await counted(item);
    expect(total).toBeLessThanOrEqual(12 * 120);
    expect(total).toBeGreaterThan(12 * 120 - 6 * 7);

    // The source now points at a table without the column.
    await fixture.command({
      query:
        'CREATE TABLE IF NOT EXISTS default.ph105_other (Timestamp DateTime64(9), Body String) ENGINE = MergeTree ORDER BY Timestamp',
    });
    try {
      await run([item], [], start + 14 * MINUTE, 2);
      source.set('from', { databaseName: 'default', tableName: 'ph105_other' });
      await check(item, start + 16 * MINUTE + 1000);
      expect((await histories(item)).at(-1)).toMatchObject({
        timeBasis: 'event_source',
        state: 'OK',
      });
    } finally {
      await fixture.command({ query: 'DROP TABLE default.ph105_other' });
    }
  });

  it('never counts logs that were brought back from the archive', async () => {
    const item = await rule('OLD');
    await check(item, start + MINUTE + 1000);
    await bulkInsertData(`default.${TABLE}`, [
      {
        Timestamp: new Date(start + 90_000),
        Body: 'OLD',
        __clicksec_ingest_version: '1',
      },
    ]);
    for (const minute of [2, 3, 4])
      await check(item, start + minute * MINUTE + 1000);
    expect(await counted(item)).toBe(0);
  });

  it('reports a ClickHouse clock that is behind instead of missing logs', async () => {
    const item = await rule('TICK');
    const ahead = Math.floor(Date.now() / MINUTE) * MINUTE + 10 * MINUTE;
    await check(item, ahead + 1000);
    const alert = await Alert.findById(item.alert._id);
    expect(alert?.executionErrors?.[0]?.message).toMatch(/clock/);
    expect(await counted(item)).toBe(0);
  });
});
