import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import {
  getLoggedInAgent,
  getServer,
  getTestFixtureClickHouseClient,
} from '@/fixtures';
import Alert, { AlertSource, AlertState, type IAlert } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import Dashboard from '@/models/dashboard';
import Team from '@/models/team';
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
  storeLogs,
  TABLE,
  tick,
} from '@/tasks/checkAlerts/__tests__/logRules';

describe('a rule whose window holds more logs than one search may read', () => {
  const server = getServer();
  // The newest whole window of a 6-hour rule, now.
  const end = Math.floor(Date.now() / (6 * HOUR)) * 6 * HOUR;
  const start = end - 6 * HOUR;

  beforeAll(() => server.start());
  beforeEach(async () => {
    await createLogTable();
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

  it('reads the window in parts and judges it once, on the whole', async () => {
    const matches = (await storeLogs(start - HOUR, end + HOUR)).filter(
      at => at >= start && at < end,
    ).length;
    // Fires only if every part counts, and none counts twice.
    const rule = await createRule('6h', {
      threshold: matches,
      thresholdType: AlertThresholdType.EQUAL,
    });
    simulateClock(end);
    await tick(end);

    expect(await AlertHistory.find({ alert: rule._id }).lean()).toMatchObject([
      {
        state: AlertState.ALERT,
        lastValues: [{ startTime: new Date(start), count: matches }],
      },
    ]);
    expect(await messages()).toHaveLength(1);
    expect((await Alert.findById(rule._id))?.executionErrors).toEqual([]);
  });

  it('says so when the rule is saved, but not for a short window', async () => {
    await storeLogs(start, Date.now());
    const { agent, team } = await getLoggedInAgent(server);
    const cost = async (id: string) =>
      (await agent.get(`/detections/${id}/window-cost`).expect(200)).body.data;

    const long = await createRule('6h', {}, team);
    expect(await cost(long.id)).toMatchObject({
      result: 'in_parts',
      maxRows: MAX_ROWS,
    });
    const short = await createRule('5m', {}, team);
    expect(await cost(short.id)).toMatchObject({ result: 'fits' });

    // SQL written by hand cannot be put together from parts.
    const connection = await Connection.findOne({ team: team._id });
    const dashboard = await Dashboard.create({
      team: team._id,
      name: 'Own SQL',
      tags: [],
      tiles: [
        {
          id: 'own-sql',
          x: 0,
          y: 0,
          w: 1,
          h: 1,
          config: {
            name: 'Own SQL',
            configType: 'sql',
            displayType: 'line',
            connection: connection?.id,
            sqlTemplate: `SELECT toStartOfInterval(Timestamp, INTERVAL {intervalSeconds:Int64} second) AS ts, countIf(SeverityNumber = 17) AS matches
              FROM default.${TABLE}
              WHERE Timestamp >= fromUnixTimestamp64Milli({startDateMilliseconds:Int64}) AND Timestamp < fromUnixTimestamp64Milli({endDateMilliseconds:Int64})
              GROUP BY ts`,
          },
        },
      ],
    });
    const ownSql = await Alert.create({
      team: team._id,
      name: 'Own SQL',
      source: AlertSource.TILE,
      dashboard: dashboard._id,
      tileId: 'own-sql',
      interval: '6h',
      threshold: 1,
      thresholdType: AlertThresholdType.ABOVE,
      channel: { type: null },
    });
    expect(await cost(ownSql.id)).toMatchObject({ result: 'too_large' });
  });

  // The lines that the guide gives for hand-written SQL.
  // A rule ignores rows whose time is not the start of an interval, so a window
  // that starts between two of them gives two rows.
  it.each([
    { name: 'on five minutes', offset: 0 },
    { name: 'not on five minutes', offset: 2 },
  ])(
    'counts the same for hand-written SQL that reads less, with a window $name',
    async ({ offset }) => {
      const due = end + offset * MINUTE;
      const from = due - 15 * MINUTE;
      await storeLogs(end - 2 * HOUR, end + HOUR);
      // One log at each edge of the window, just inside and just outside, and
      // one in the middle.
      const fixture = await getTestFixtureClickHouseClient();
      for (const at of [from - 1, from, from + 7 * MINUTE, due - 1, due])
        await fixture.command({
          query: `INSERT INTO default.${TABLE} (Timestamp, Body, SeverityNumber) SELECT fromUnixTimestamp64Milli(toInt64(${at})), 'LOG', 21`,
        });
      const team = await Team.create({ name: 'Own SQL' });
      // This makes the connection too.
      await createRule('5m', {}, team);
      const connection = await Connection.findOne({ team: team._id });
      const both = `
        AND toStartOfFiveMinutes(Timestamp) >= toStartOfFiveMinutes($__fromTime_ms)
        AND toStartOfFiveMinutes(Timestamp) <= toStartOfFiveMinutes($__toTime_ms)`;
      const rules: IAlert[] = [];
      for (const [id, lines] of Object.entries({ plain: '', less: both })) {
        const dashboard = await Dashboard.create({
          team: team._id,
          name: id,
          tags: [],
          tiles: [
            {
              id,
              x: 0,
              y: 0,
              w: 1,
              h: 1,
              config: {
                name: id,
                configType: 'sql',
                displayType: 'line',
                connection: connection?.id,
                sqlTemplate: `SELECT $__timeInterval(Timestamp) AS ts, count() AS matches
                  FROM default.${TABLE}
                  WHERE Timestamp >= $__fromTime_ms AND Timestamp < $__toTime_ms${lines}
                    AND SeverityNumber = 21
                  GROUP BY ts`,
              },
            },
          ],
        });
        rules.push(
          await Alert.create({
            team: team._id,
            name: id,
            source: AlertSource.TILE,
            dashboard: dashboard._id,
            tileId: id,
            interval: '15m',
            scheduleOffsetMinutes: offset,
            threshold: 1,
            thresholdType: AlertThresholdType.ABOVE,
            channel: { type: null },
          }),
        );
      }
      simulateClock(due);
      await tick(due);
      const counts: number[] = [];
      for (const rule of rules)
        counts.push(
          (await checked(rule)).reduce((sum, { count }) => sum + count, 0),
        );
      expect(counts).toEqual([3, 3]);
    },
  );

  it('does not show the estimate to another team', async () => {
    const { agent } = await getLoggedInAgent(server);
    const otherTeam = await Team.create({ name: 'Other team' });
    const rule = await createRule('5m', {}, otherTeam);
    await agent.get(`/detections/${rule.id}/window-cost`).expect(404);
  });
});
