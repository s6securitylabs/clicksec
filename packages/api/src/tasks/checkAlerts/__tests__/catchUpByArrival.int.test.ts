import { getServer, getTestFixtureClickHouseClient } from '@/fixtures';
import AlertGap from '@/models/alertGap';
import AlertHistory from '@/models/alertHistory';
import {
  checked,
  createLogTable,
  createRule,
  dropLogTable,
  HOUR,
  MAX_ROWS,
  messages,
  MINUTE,
  simulateClock,
  stopAndCatchUp,
  storeLogs,
  TABLE,
  tick,
} from '@/tasks/checkAlerts/__tests__/logRules';
import { ARRIVAL_SETTLE_MS } from '@/tasks/checkAlerts/arrivalTime';

// The same as catchUp.int.test.ts, for a table with the index by which rules
// count logs when they arrive.
describe('a rule by arrival time catches up after the alert checks were stopped', () => {
  const server = getServer();
  const command = async (query: string) =>
    (await getTestFixtureClickHouseClient()).command({ query });

  beforeAll(() => server.start());
  beforeEach(async () => {
    await createLogTable();
    await command(
      `ALTER TABLE default.${TABLE} ADD INDEX idx_clicksec_arrival __clicksec_ingest_version TYPE minmax GRANULARITY 1`,
    );
    jest.replaceProperty(process, 'env', {
      ...process.env,
      ALERT_SEARCH_MAX_ROWS: String(MAX_ROWS),
    });
  });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await server.clearDBs();
  });
  afterAll(async () => {
    await dropLogTable();
    await server.stop();
  });

  /** Logs with a match, written evenly over some time, that arrive together. */
  const storeLate = (
    count: number,
    [from, to]: [number, number],
    arrived: number,
  ) =>
    command(`INSERT INTO default.${TABLE} (Timestamp, Body, SeverityNumber, __clicksec_ingest_version)
      SELECT fromUnixTimestamp64Milli(toInt64(${from} + number * ${Math.floor((to - from) / count)})), 'LATE', 17, toUInt64(${arrived} + number % 1000) * 1000000
      FROM numbers(${count})`);

  it.each([
    { interval: '5m' as const, stopHours: 4 },
    { interval: '15m' as const, stopHours: 72 },
  ])(
    'checks every $interval window of a stop of $stopHours hours once, and new windows on time',
    async ({ interval, stopHours }) => {
      const { rule } = await stopAndCatchUp(
        interval,
        stopHours,
        ARRIVAL_SETTLE_MS,
      );
      const bases = await AlertHistory.distinct('timeBasis', {
        alert: rule._id,
      });
      expect(bases).toEqual(['arrival']);
    },
    300_000,
  );

  it('counts logs that agents had kept during the stop', async () => {
    const stopped =
      Math.floor(Date.now() / (15 * MINUTE)) * 15 * MINUTE - 8 * HOUR;
    const back = stopped + 4 * HOUR;
    const late = back - 62 * MINUTE;
    await storeLogs(stopped - HOUR, back + HOUR);
    // Written over the two hours after the stop, arrived together.
    await storeLate(30, [stopped, stopped + 2 * HOUR], late);
    // An old log of three days ago makes ClickSec look back further.
    await storeLate(1, [stopped - 72 * HOUR, stopped - 71 * HOUR], late);
    const rule = await createRule('5m', { threshold: 25 });
    simulateClock(stopped);
    for (const at of [stopped, stopped + MINUTE]) await tick(at);
    for (let minute = 0; minute < 40; minute++)
      await tick(back + minute * MINUTE);

    const window = Math.floor(late / (5 * MINUTE)) * 5 * MINUTE;
    const gaps = await AlertGap.find({ alert: rule._id }).lean();
    expect(gaps.map(({ late, finishedAt }) => [!!late, !!finishedAt])).toEqual(
      expect.arrayContaining([
        [false, true],
        [true, true],
      ]),
    );
    const fired = await AlertHistory.find({
      alert: rule._id,
      state: 'ALERT',
    }).lean();
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      counts: 1,
      gap: { firstMatch: new Date(window), lastMatch: new Date(window) },
    });
    // The finding holds what was counted on time and late, 31 in all.
    const total = fired[0].lastValues.find(
      ({ startTime }) => startTime.getTime() === window,
    );
    const onTime = (await checked(rule)).find(({ from }) => from === window);
    expect(total?.count).toBe(31 + (onTime?.count ?? 0));
    // Nothing is left to say about unchecked logs.
    expect(
      await AlertHistory.countDocuments({
        alert: rule._id,
        uncheckedLogs: { $exists: true },
        'uncheckedLogs.checkedAt': { $exists: false },
      }),
    ).toBe(0);
    expect((await messages()).map(({ title }) => title)).toEqual([
      '✅ Matches: 1 match found late',
    ]);
  }, 180_000);

  it('counts logs kept during the stop in which a rule goes over to arrival time', async () => {
    const stopped =
      Math.floor(Date.now() / (15 * MINUTE)) * 15 * MINUTE - 6 * HOUR;
    const back = stopped + 4 * HOUR;
    const rule = await createRule('5m', { threshold: 25 });
    await command(
      `ALTER TABLE default.${TABLE} DROP INDEX idx_clicksec_arrival`,
    );
    simulateClock(stopped);
    await tick(stopped);
    await command(
      `ALTER TABLE default.${TABLE} ADD INDEX idx_clicksec_arrival __clicksec_ingest_version TYPE minmax GRANULARITY 1`,
    );
    // Some are older than the last check, but came after it.
    const arrived = stopped + 2 * HOUR + MINUTE;
    await storeLate(
      30,
      [stopped - 30 * MINUTE, stopped + 30 * MINUTE],
      arrived,
    );
    for (let minute = 0; minute < 15; minute++)
      await tick(back + minute * MINUTE);

    const late = await AlertGap.findOne({
      alert: rule._id,
      late: { $exists: true },
    }).lean();
    expect(late?.finishedAt).toBeDefined();
    expect(late?.from.getTime()).toBeGreaterThanOrEqual(stopped);
    const fired = await AlertHistory.find({
      alert: rule._id,
      state: 'ALERT',
    }).lean();
    expect(fired.map(({ lastValues }) => lastValues)).toEqual([
      [
        expect.objectContaining({
          startTime: new Date(stopped + 2 * HOUR),
          count: 30,
        }),
      ],
    ]);
  }, 180_000);

  it('goes over to arrival time after a stop without losing or repeating a log', async () => {
    const stopped =
      Math.floor(Date.now() / (15 * MINUTE)) * 15 * MINUTE - 6 * HOUR;
    const back = stopped + 4 * HOUR;
    const end = back + 30 * MINUTE;
    const matches = await storeLogs(stopped - HOUR, end);
    const rule = await createRule('5m');
    await command(
      `ALTER TABLE default.${TABLE} DROP INDEX idx_clicksec_arrival`,
    );
    simulateClock(stopped);
    await tick(stopped);
    await command(
      `ALTER TABLE default.${TABLE} ADD INDEX idx_clicksec_arrival __clicksec_ingest_version TYPE minmax GRANULARITY 1`,
    );
    await command(
      `ALTER TABLE default.${TABLE} MATERIALIZE INDEX idx_clicksec_arrival SETTINGS mutations_sync = 2`,
    );
    for (let at = back; at <= end + MINUTE; at += MINUTE) await tick(at);

    const windows = await checked(rule);
    expect(new Set(windows.map(({ from }) => from)).size).toBe(windows.length);
    expect(windows.reduce((sum, { count }) => sum + count, 0)).toBe(
      matches.filter(at => at >= stopped - 5 * MINUTE && at < end).length,
    );
    const newest = await AlertHistory.findOne({ alert: rule._id }).sort({
      createdAt: -1,
    });
    expect(newest?.timeBasis).toBe('arrival');
  }, 180_000);
});
