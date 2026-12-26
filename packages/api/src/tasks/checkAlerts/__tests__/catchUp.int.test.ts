import mongoose from 'mongoose';

import { getServer, getTestFixtureClickHouseClient } from '@/fixtures';
import Alert, {
  AlertSource,
  AlertState,
  AlertThresholdType,
  type IAlert,
} from '@/models/alert';
import AlertGap from '@/models/alertGap';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import Dashboard from '@/models/dashboard';
import { updateDetectionWithHistory } from '@/models/detectionVersionHistory';
import SuppressionRule from '@/models/suppressionRule';
import { NoticeModel, ProblemModel } from '@/storage/notifications/model';
import * as checkAlerts from '@/tasks/checkAlerts';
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

// The whole scheduler runs here, once for each simulated minute. Only the
// clock is replaced, so the test does not depend on how a rule catches up.
describe('a rule catches up after the alert checks were stopped', () => {
  const server = getServer();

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

  it.each([
    { interval: '5m' as const, stopHours: 4 },
    { interval: '1m' as const, stopHours: 6 },
    { interval: '15m' as const, stopHours: 7 },
    { interval: '15m' as const, stopHours: 72 },
  ])(
    'checks every $interval window of a stop of $stopHours hours once, and new windows on time',
    ({ interval, stopHours }) => stopAndCatchUp(interval, stopHours),
    300_000,
  );

  describe('with a few logs', () => {
    const stopped =
      Math.floor(Date.now() / (15 * MINUTE)) * 15 * MINUTE - 30 * HOUR;

    const storeMatches = async (...times: number[]) => {
      const fixture = await getTestFixtureClickHouseClient();
      for (const at of times)
        await fixture.command({
          query: `INSERT INTO default.${TABLE} (Timestamp, Body, SeverityNumber) SELECT fromUnixTimestamp64Milli(toInt64(${at})), 'LOG', 17`,
        });
    };
    /** A check at `stopped`, nothing for some hours, and rounds after that. */
    const stopFor = async (hours: number, rounds: number) => {
      const back = stopped + hours * HOUR;
      await tick(stopped);
      for (let i = 0; i < rounds; i++) await tick(back + i * MINUTE);
      return back;
    };
    const change = async (rule: IAlert, at: number, update: object) => {
      await updateDetectionWithHistory({
        team: rule.team.toString(),
        detectionId: rule.id,
        actor: {
          userId: new mongoose.Types.ObjectId().toString(),
          email: 'catch-up@example.com',
        },
        at: new Date(at),
        update: { $set: update },
      });
    };
    const windowsBetween = async (rule: IAlert, from: number, to: number) =>
      (await checked(rule)).filter(w => w.from >= from && w.from < to).length;

    beforeEach(() => simulateClock(stopped));

    it('sends one message about the first match and one when it is done', async () => {
      const rule = await createRule('5m');
      const first = stopped + 62 * MINUTE;
      const last = stopped + 141 * MINUTE;
      await storeMatches(first, stopped + 90 * MINUTE, last);
      await stopFor(4, 6);

      const [found, summary, ...others] = await messages();
      expect(others).toEqual([]);
      expect(found.title).toContain('🚨');
      expect(found.body).toContain('Found late');
      expect(summary.title).toBe('✅ Matches: 3 matches found late');
      expect(summary.body).toContain('It matched in 3 windows');
      // A receiver joins them by this, and nothing stays open.
      expect(summary.notice).toEqual(found.notice);
      expect(summary.details.groupId).toBe(found.details.groupId);
      expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(0);
      expect(await NoticeModel.countDocuments({ closedAt: null })).toBe(0);
      expect(await AlertGap.findOne({ alert: rule._id })).toMatchObject({
        from: new Date(stopped),
        matches: 3,
        firstMatch: new Date(stopped + 60 * MINUTE),
        lastMatch: new Date(stopped + 140 * MINUTE),
        finishedAt: expect.any(Date),
      });
      // What was found late is not the present state of the rule.
      expect((await Alert.findById(rule._id))?.state).toBe(AlertState.OK);
    });

    it('sends only the summary if the rule is firing already', async () => {
      await createRule('5m');
      const back = stopped + 4 * HOUR;
      await storeMatches(stopped + HOUR, back - MINUTE);
      await stopFor(4, 4);
      const all = await messages();
      expect(all).toHaveLength(2);
      expect(all[0].body).not.toContain('Found late');
      expect(all[1].title).toBe('✅ Matches: 1 match found late');
      // The summary does not end the problem that the rule has now.
      expect(all[1].notice).not.toEqual(all[0].notice);
      expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(1);
    });

    it('sends nothing while the rule is silenced', async () => {
      const rule = await createRule('5m', {
        silenced: {
          at: new Date(stopped),
          until: new Date(Date.now() + 48 * HOUR),
        },
      });
      await storeMatches(stopped + HOUR);
      await stopFor(4, 4);
      expect(await messages()).toEqual([]);
      expect(await ProblemModel.countDocuments()).toBe(0);
      expect(await AlertGap.findOne({ alert: rule._id })).toMatchObject({
        matches: 1,
        finishedAt: expect.any(Date),
      });
    });

    it('does not hold back a message about now', async () => {
      const rule = await createRule('5m');
      await SuppressionRule.create({
        team: rule.team,
        alert: rule._id,
        name: 'Quiet',
        windowMinutes: 60,
      });
      const back = stopped + 4 * HOUR;
      // Found late, half an hour before the rule fires now.
      await storeMatches(back - 30 * MINUTE, back + 6 * MINUTE);
      await stopFor(4, 12);
      const all = await messages();
      expect(all).toHaveLength(3);
      expect(all[0].body).toContain('Found late');
      expect(all[1].title).toBe('✅ Matches: 1 match found late');
      expect(all[2]).toMatchObject({
        kind: 'problem',
        body: expect.not.stringContaining('Found late'),
      });
    });

    it('sends nothing if nothing matched', async () => {
      const rule = await createRule('5m');
      const back = await stopFor(4, 2);
      expect(await messages()).toEqual([]);
      expect(await windowsBetween(rule, stopped, back)).toBe(48);
    });

    it('says that no logs are stored when a rule fires on too few', async () => {
      const rule = await createRule('5m', {
        thresholdType: AlertThresholdType.BELOW,
      });
      const back = stopped + 4 * HOUR;
      // The rule is quiet before and after the stop.
      await storeMatches(
        stopped - MINUTE,
        back - MINUTE,
        back + MINUTE,
        back + 6 * MINUTE,
      );
      await stopFor(4, 4);
      const all = await messages();
      expect(all).toHaveLength(2);
      expect(all[1].body).toContain('No logs at all are stored');
      expect((await AlertGap.findOne({ alert: rule._id }))?.matches).toBe(47);
    });

    it('closes a missed period with more logs than one search may read', async () => {
      const rule = await createRule('5m', {
        thresholdType: AlertThresholdType.BELOW,
      });
      const back = stopped + 7 * HOUR;
      await storeLogs(stopped - HOUR, back + HOUR);
      await stopFor(7, 4);
      const gap = await AlertGap.findOne({ alert: rule._id }).lean();
      expect(gap?.finishedAt).toEqual(expect.any(Date));
      const all = await messages();
      expect(all.length).toBeGreaterThan(0);
      for (const { body } of all)
        expect(body).not.toContain('No logs at all are stored');
    });

    it('does not count the time in which the rule was off', async () => {
      const rule = await createRule('5m');
      await tick(stopped);
      await change(rule, stopped + HOUR, { enabled: false });
      await change(rule, stopped + 3 * HOUR, { enabled: true });
      const back = stopped + 4 * HOUR;
      await tick(back);
      await tick(back + MINUTE);
      expect(await windowsBetween(rule, stopped, stopped + HOUR)).toBe(12);
      expect(
        await windowsBetween(rule, stopped + HOUR, stopped + 3 * HOUR),
      ).toBe(0);
      expect(await windowsBetween(rule, stopped + 3 * HOUR, back)).toBe(12);
    });

    it('does not count the time before the schedule starts', async () => {
      const rule = await createRule('5m');
      await tick(stopped);
      await change(rule, stopped + MINUTE, {
        scheduleStartAt: new Date(stopped + 3 * HOUR),
      });
      const back = stopped + 4 * HOUR;
      await tick(back);
      await tick(back + MINUTE);
      expect(await windowsBetween(rule, stopped, stopped + 3 * HOUR)).toBe(0);
      expect(await windowsBetween(rule, stopped + 3 * HOUR, back)).toBe(12);
    });

    it('starts a rule without earlier checks now', async () => {
      const rule = await createRule('5m');
      await tick(stopped);
      expect(await checked(rule)).toHaveLength(1);
      expect(await AlertGap.countDocuments()).toBe(0);
    });

    it('takes what an older release checked meanwhile as checked', async () => {
      const rule = await createRule('5m');
      await tick(stopped);
      // An older release stores findings, but does not know `checkedTo`.
      const back = stopped + 4 * HOUR;
      await AlertHistory.create({
        alert: rule._id,
        createdAt: new Date(back - 5 * MINUTE),
        state: AlertState.OK,
        counts: 0,
        lastValues: [],
      });
      await tick(back);
      expect(await AlertGap.countDocuments()).toBe(0);
      expect(await windowsBetween(rule, stopped, back)).toBe(1);
    });

    it('uses the rule as it is now, and says so on the finding', async () => {
      const rule = await createRule('5m');
      await tick(stopped);
      const back = stopped + 4 * HOUR;
      await tick(back - HOUR);
      const gap = await AlertGap.findOne({ alert: rule._id });
      // Leave the gap open, as if the app had stopped again at once.
      await AlertGap.updateOne(
        { _id: gap?._id },
        { $set: { checkedTo: gap?.from }, $unset: { finishedAt: 1 } },
      );
      await AlertHistory.deleteMany({ gap: { $exists: true } });
      await change(rule, back - MINUTE, { threshold: 2 });
      await storeMatches(stopped + HOUR, stopped + HOUR + 1);
      await tick(back);
      await tick(back + MINUTE);
      const late = await AlertHistory.find({ 'gap.id': gap?._id }).lean();
      expect(late.length).toBeGreaterThan(0);
      expect(late.every(({ gap }) => gap?.ruleChanged)).toBe(true);
      expect(late.filter(h => h.state === AlertState.ALERT)).toHaveLength(1);
    });

    it('leaves out one window that is too large, and says so', async () => {
      const rule = await createRule('5m');
      const large = stopped + 2 * HOUR;
      const fixture = await getTestFixtureClickHouseClient();
      await fixture.command({
        query: `INSERT INTO default.${TABLE} (Timestamp, Body, SeverityNumber)
          SELECT fromUnixTimestamp64Milli(toInt64(${large} + number)), 'LOG', 9 FROM numbers(${MAX_ROWS * 1.5})`,
      });
      await storeMatches(stopped + HOUR, stopped + 3 * HOUR);
      const back = await stopFor(4, 8);
      const gap = await AlertGap.findOne({ alert: rule._id }).lean();
      expect(gap).toMatchObject({
        matches: 2,
        finishedAt: expect.any(Date),
        leftOut: [
          {
            from: new Date(large),
            to: new Date(large + 5 * MINUTE),
            reason: 'too_large',
          },
        ],
      });
      expect(await windowsBetween(rule, stopped, back)).toBe(47);
      expect((await messages()).at(-1)?.body).toContain('Not checked');
    });

    it('stays at one window at a time for SQL that counts all into the newest', async () => {
      const rule = await createRule('5m');
      const connection = await Connection.findOne({ team: rule.team });
      const dashboard = await Dashboard.create({
        team: rule.team,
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
              sqlTemplate: `SELECT toDateTime(intDiv({endDateMilliseconds:Int64}, 1000) - {intervalSeconds:Int64}) AS ts, countIf(SeverityNumber = 17) AS matches
                FROM default.${TABLE}
                WHERE Timestamp >= fromUnixTimestamp64Milli({startDateMilliseconds:Int64}) AND Timestamp < fromUnixTimestamp64Milli({endDateMilliseconds:Int64})`,
            },
          },
        ],
      });
      await Alert.updateOne(
        { _id: rule._id },
        {
          $set: {
            source: AlertSource.TILE,
            dashboard: dashboard._id,
            tileId: 'own-sql',
          },
          $unset: { savedSearch: 1 },
        },
      );
      await storeMatches(stopped + HOUR, stopped + 3 * HOUR);
      const back = await stopFor(4, 2);
      expect(await windowsBetween(rule, stopped, back)).toBe(48);
      const gap = await AlertGap.findOne({ alert: rule._id });
      expect(gap).toMatchObject({ matches: 2, finishedAt: expect.any(Date) });
      // One for each window that the first check left, one search that found
      // this out, and the summary.
      expect(gap?.turns).toBeLessThanOrEqual(50);
    });

    // On live, about every fifth round takes 18 to 34 seconds.
    it.each([
      { seconds: [34], quietRounds: 0 },
      { seconds: [5, 5, 5, 5, 34], quietRounds: 0 },
      { seconds: [57], quietRounds: 5 },
    ])(
      'moves on when the normal checks take $seconds seconds',
      async ({ seconds, quietRounds }) => {
        const rule = await createRule('1m');
        await tick(stopped);
        let round = 0;
        const check = checkAlerts.processAlert;
        jest
          .spyOn(checkAlerts, 'processAlert')
          .mockImplementation(async (...args) => {
            await check(...args);
            jest.setSystemTime(
              Date.now() + seconds[round % seconds.length] * 1000,
            );
          });
        // Each piece takes 8 seconds.
        const turn = AlertGap.findOneAndUpdate.bind(AlertGap);
        jest
          .spyOn(AlertGap, 'findOneAndUpdate')
          .mockImplementation((...args: Parameters<typeof turn>) => {
            jest.setSystemTime(Date.now() + 8_000);
            return turn(...args);
          });
        const back = stopped + 12 * HOUR;
        const progress: number[] = [];
        const endOfRound: number[] = [];
        let done = false;
        for (; round < 100 && !done; round++) {
          await tick(back + round * MINUTE);
          endOfRound.push(Date.now() - (back + round * MINUTE));
          const gap = await AlertGap.findOne({ alert: rule._id }).lean();
          done = gap?.finishedAt !== undefined;
          // The last step sends the summary and moves no further.
          progress.push(done ? Infinity : (gap?.checkedTo.getTime() ?? 0));
        }
        expect(done).toBe(true);
        // It never stands still for longer than expected.
        let still = 0;
        let longest = 0;
        progress.forEach((at, i) => {
          still = at === (progress[i - 1] ?? stopped) ? still + 1 : 0;
          longest = Math.max(longest, still);
        });
        expect(longest).toBe(quietRounds);
        // Every minute still got its normal check, and nothing came twice.
        const windows = (await checked(rule)).map(({ from }) => from);
        expect(new Set(windows).size).toBe(windows.length);
        expect(windows).toHaveLength(12 * 60 + round);
        // Rounds with time to spare end within their minute.
        if (quietRounds === 0)
          expect(Math.max(...endOfRound)).toBeLessThan(MINUTE);
      },
      120_000,
    );
  });
});
