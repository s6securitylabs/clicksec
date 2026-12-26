import { WebhookService } from '@hyperdx/common-utils/dist/types';
import ms from 'ms';

import * as config from '@/config';
import { createTeam } from '@/controllers/team';
import { getTestFixtureClickHouseClient } from '@/fixtures';
import Alert, {
  AlertSource,
  AlertThresholdType,
  type IAlert,
} from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { Source } from '@/models/source';
import type { ITeam } from '@/models/team';
import { MessageModel } from '@/storage/notifications/model';
import CheckAlertTask from '@/tasks/checkAlerts';
import { TaskName } from '@/tasks/types';
import { createTestWebhook } from '@/testSupport/webhooks';

/**
 * For integration tests that run the whole scheduler, once for each simulated
 * minute, on a table with many logs.
 */
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const TABLE = 'otel_logs_rules';
// Live stores about 585,000 logs an hour and lets a search read 3,000,000.
// This is the same proportion, about 5 hours, with 30 times fewer logs.
export const LOGS_PER_HOUR = 20_000;
export const MAX_ROWS = 100_000;
/** One log in this many matches the rule: about one in 37 minutes. */
const MATCH_EVERY = 12_345;

export const dropLogTable = async () => {
  const fixture = await getTestFixtureClickHouseClient();
  await fixture.command({
    query: `DROP TABLE IF EXISTS default.${TABLE} SYNC`,
  });
};
export const createLogTable = async () => {
  await dropLogTable();
  const fixture = await getTestFixtureClickHouseClient();
  await fixture.command({
    query: `CREATE TABLE default.${TABLE} AS default.otel_logs`,
  });
  // Building the text indexes for this many logs takes more memory than the
  // test database has. No search here uses them.
  const indexes = await fixture.query({
    query: `SELECT name FROM system.data_skipping_indices WHERE database = 'default' AND table = '${TABLE}'`,
    format: 'JSONEachRow',
  });
  const names = (await indexes.json()) as { name: string }[];
  for (const { name } of names)
    await fixture.command({
      query: `ALTER TABLE default.${TABLE} DROP INDEX ${name}`,
    });
};

/** A rule that counts the matching logs. */
export const createRule = async (
  interval: IAlert['interval'],
  fields: Partial<IAlert> = {},
  inTeam?: { _id: ITeam['_id'] },
) => {
  const team = inTeam ?? (await createTeam({ name: 'Rules' }));
  const connection = await Connection.create({
    team: team._id,
    name: 'ClickHouse',
    host: config.CLICKHOUSE_HOST,
    username: config.CLICKHOUSE_USER,
    password: config.CLICKHOUSE_PASSWORD,
  });
  const source = await Source.create({
    kind: 'log',
    team: team._id,
    from: { databaseName: 'default', tableName: TABLE },
    timestampValueExpression: 'Timestamp',
    connection: connection.id,
    name: 'Logs',
  });
  const savedSearch = await new SavedSearch({
    team: team._id,
    name: 'Matches',
    select: 'Body',
    // No index helps with this column, so a search reads the whole period.
    where: 'SeverityNumber = 17',
    whereLanguage: 'sql',
    orderBy: 'Timestamp',
    source: source.id,
    tags: [],
  }).save();
  const webhook = await createTestWebhook({
    team: team._id,
    service: WebhookService.Slack,
    url: 'https://hooks.slack.com/services/log-rule',
    // Names are unique in a team, and a test can make several rules.
    name: `Log rule ${savedSearch.id}`,
  });
  return Alert.create({
    team: team._id,
    name: 'Matches',
    source: AlertSource.SAVED_SEARCH,
    savedSearch: savedSearch._id,
    interval,
    threshold: 1,
    thresholdType: AlertThresholdType.ABOVE,
    channel: { type: 'webhook', webhookId: webhook.id },
    ...fields,
  });
};

/** Store evenly spaced logs and return when the matching ones were written. */
export const storeLogs = async (from: number, to: number) => {
  const step = HOUR / LOGS_PER_HOUR;
  const count = Math.floor((to - from) / step);
  const fixture = await getTestFixtureClickHouseClient();
  // In steps: storing many logs at once takes more memory than the test database
  // has.
  const atOnce = 200_000;
  for (let first = 0; first < count; first += atOnce)
    await fixture.command({
      query: `INSERT INTO default.${TABLE} (Timestamp, Body, SeverityNumber, __clicksec_ingest_version)
      SELECT fromUnixTimestamp64Milli(toInt64(${from} + number * ${step}) AS at), 'LOG', if(number % ${MATCH_EVERY} = 0, 17, 9), toUInt64(at) * 1000000
      FROM numbers(${first}, ${Math.min(atOnce, count - first)})`,
      clickhouse_settings: {
        max_partitions_per_insert_block: 0,
        max_threads: 1,
        max_block_size: '20000',
        min_insert_block_size_rows: '20000',
        min_insert_block_size_bytes: '0',
      },
    });
  await fixture.command({ query: `OPTIMIZE TABLE default.${TABLE} FINAL` });
  return Array.from(
    { length: Math.ceil(count / MATCH_EVERY) },
    (_, i) => from + i * MATCH_EVERY * step,
  );
};

// MongoDB and ClickHouse still need the real timers.
export const simulateClock = (now: number) =>
  jest.useFakeTimers({
    now,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });

/** One round of the scheduler, a second after the minute began. */
export const tick = async (at: number) => {
  jest.setSystemTime(at + 1000);
  await new CheckAlertTask({
    taskName: TaskName.CHECK_ALERTS,
    sourceTimeoutMs: 10_000,
  }).execute();
};

/** The messages for the webhook, oldest first. */
export const messages = () =>
  MessageModel.find().sort({ createdAt: 1, number: 1, _id: 1 }).lean();

/** Every window that was judged, in the order of the findings. */
export const checked = async (rule: IAlert) =>
  (
    await AlertHistory.find({ alert: rule.id, state: { $ne: 'ERROR' } })
      .sort({ _id: 1 })
      .lean()
  ).flatMap(({ lastValues }) =>
    lastValues.map(({ startTime, count }) => ({
      from: startTime.getTime(),
      count,
    })),
  );

/**
 * Store many logs, stop the checks for some hours and let them go on for an
 * hour. Every window must be checked once, the missed ones in order, and new
 * ones on time.
 */
export const stopAndCatchUp = async (
  interval: '1m' | '5m' | '15m',
  stopHours: number,
  /** How long after its end a window is due. */
  settleMs = 0,
) => {
  const size = ms(interval);
  // A window that is due a little after its end is seen a minute later.
  const due = settleMs > 0 ? MINUTE : 0;
  const minutesAfter = 60;
  const stopped =
    Math.floor(Date.now() / (15 * MINUTE)) * 15 * MINUTE -
    (stopHours + 2) * HOUR;
  const back = stopped + stopHours * HOUR;
  const end = back + minutesAfter * MINUTE;
  const matches = await storeLogs(stopped - HOUR, end);
  const rule = await createRule(interval);

  simulateClock(stopped);
  await tick(stopped + due);
  expect(await checked(rule)).toEqual([
    expect.objectContaining({ from: stopped - size }),
  ]);

  const late: number[] = [];
  for (let minute = 0; minute <= minutesAfter; minute++) {
    const now = back + due + minute * MINUTE;
    await tick(now);
    const newest = Math.floor((now + 1000 - settleMs) / size) * size - size;
    if (!(await checked(rule)).some(({ from }) => from === newest))
      late.push(minute);
  }

  const windows = await checked(rule);
  const expected = Array.from(
    { length: (end - stopped) / size + 1 },
    (_, i) => stopped + (i - 1) * size,
  ).map(from => ({
    from,
    count: matches.filter(at => at >= from && at < from + size).length,
  }));
  expect({
    minutesWithoutTheNewestWindow: late,
    windows: [...windows].sort((a, b) => a.from - b.from),
  }).toEqual({ minutesWithoutTheNewestWindow: [], windows: expected });
  // The missed windows are checked in order, oldest first.
  const missed = windows.filter(
    ({ from }) => from >= stopped && from < back - size,
  );
  expect(missed).toEqual([...missed].sort((a, b) => a.from - b.from));
  return { rule, stopped, back };
};
