import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import {
  isBuilderChartConfig,
  isRawSqlSavedChartConfig,
} from '@hyperdx/common-utils/dist/guards';
import {
  type BuilderChartConfigWithOptDateRange,
  type ChartConfigWithOptDateRange,
  SourceKind,
} from '@hyperdx/common-utils/dist/types';
import { serializeError } from 'serialize-error';

import AlertGap, { type IAlertGap } from '@/models/alertGap';
import AlertHistory, {
  type AlertTimeBasis,
  type IUncheckedLogs,
} from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';
import { getAlertKeyPrefix } from '@/tasks/checkAlerts/alertGroups';
import { isReadLimitError } from '@/tasks/checkAlerts/errors';
import type { AggregatedAlertHistory } from '@/tasks/checkAlerts/evaluationHistories';
import {
  type AlertDetails,
  AlertTaskType,
} from '@/tasks/checkAlerts/providers';
import { readAlertBudget } from '@/tasks/checkAlerts/searchBudget';
import logger from '@/utils/logger';

// Rules on otel_logs count a log in the window in which it arrived, so a log
// that arrives late is still counted, once. The design and its limits are in
// docs/clicksec/alert-arrival-time.md.

const ARRIVAL_COLUMN = '__clicksec_ingest_version';
const ARRIVAL_INDEX = 'idx_clicksec_arrival';
const PART_PRUNING = 'use_statistics_for_part_pruning';
/** Every table that has the arrival column also has this one. */
const EVENT_COLUMN = 'Timestamp';
const ARRIVAL_AS_TIME = `fromUnixTimestamp64Nano(toInt64(${ARRIVAL_COLUMN}))`;

/**
 * A window is checked only when it ended at least this long ago. ClickHouse
 * sets the arrival time when an insert starts, and the rows can be read when
 * it ends. The collector gives up on an insert after 5 seconds.
 */
export const ARRIVAL_SETTLE_MS = 30_000;
/** ClickHouse's own clock must be at least this far past the window's end. */
const CLOCK_MARGIN_MS = 10_000;

/**
 * A log is late if it arrived longer than this after it was written. A check
 * that would pass the search limit leaves late logs to catchUp/lateLogs.ts.
 */
export const LATE_AFTER_MS = 60 * 60_000;

/** What a check by arrival time reads. The end is exclusive. */
export type ArrivalRange = {
  from: Date;
  to: Date;
  /**
   * Set for the first check by arrival time of a rule that used event time
   * before. That earlier check covered logs dated before `datedBefore` that had
   * arrived by `ranAt`; everything else is still to be counted.
   */
  alreadyCounted?: { datedBefore: Date; ranAt: Date };
  /**
   * Which logs to count. Without this all of them, `prompt` leaves out the late
   * ones, and with two dates only late logs written between them count. What
   * is late does not depend on the range, so a range can be cut anywhere.
   */
  only?: 'prompt' | { writtenFrom: Date; writtenTo: Date };
};

/** The most recent check of this rule, over all its groups. */
export function latestCheck(
  alertId: string,
  previousMap: AlertDetails['previousMap'],
): AggregatedAlertHistory | undefined {
  let latest: AggregatedAlertHistory | undefined;
  for (const [key, history] of previousMap) {
    if (key !== alertId && !key.startsWith(getAlertKeyPrefix(alertId)))
      continue;
    if (!latest || history.createdAt > latest.createdAt) latest = history;
  }
  return latest;
}

/** What the rule and its source allow, before looking at the table. */
export function possibleTimeBasis(details: AlertDetails): AlertTimeBasis {
  if (details.alert.correlation != null) return 'event_correlation';
  if (
    details.taskType === AlertTaskType.TILE &&
    isRawSqlSavedChartConfig(details.tile.config)
  )
    return 'event_sql';
  const { source } = details;
  if (source?.kind !== SourceKind.Log) return 'event_source';
  if (source.from.clicksecExactRead != null) return 'event_repeats_removed';
  if (source.materializedViews?.length) return 'event_summary_table';
  return 'arrival';
}

async function tableTimeBasis(
  client: ClickhouseClient,
  from: { databaseName: string; tableName: string },
  connectionId: string,
  started: boolean,
): Promise<AlertTimeBasis> {
  const query_params = { db: from.databaseName, table: from.tableName };
  // The client of the rules refuses the bare word "settings", so quote it.
  const schema = await client
    .query<'JSON'>({
      query: `SELECT
  (SELECT count() FROM system.columns WHERE database = {db:String} AND table = {table:String}
     AND name = '${ARRIVAL_COLUMN}' AND type = 'UInt64' AND position(default_expression, 'now64') > 0) AS columns,
  (SELECT count() FROM system.data_skipping_indices WHERE database = {db:String} AND table = {table:String}
     AND name = '${ARRIVAL_INDEX}') AS indexes,
  (SELECT count() FROM system.\`settings\` WHERE name = '${PART_PRUNING}') AS pruning`,
      query_params,
      connectionId,
      format: 'JSON',
    })
    .then(result =>
      result.json<Record<'columns' | 'indexes' | 'pruning', string | number>>(),
    );
  if (!Number(schema.data[0]?.columns)) return 'event_source';
  if (!Number(schema.data[0]?.indexes)) return 'event_index_missing';
  if (started) return 'arrival';
  // No log arrived before 1, so the only rows ClickHouse would read are those
  // in parts for which the index has not been built yet. ClickHouse can also
  // skip whole parts through its own statistics, which says nothing about the
  // index, so leave those out.
  const estimate = await client
    .query<'JSON'>({
      query: `EXPLAIN ESTIMATE SELECT sum(${ARRIVAL_COLUMN}) FROM {db:Identifier}.{table:Identifier} WHERE ${ARRIVAL_COLUMN} < 1`,
      ...(Number(schema.data[0]?.pruning) && {
        clickhouse_settings: { [PART_PRUNING]: 0 },
      }),
      query_params,
      connectionId,
      format: 'JSON',
    })
    .then(result => result.json<{ rows: string | number }>());
  const withoutIndex = estimate.data.reduce(
    (sum, part) => sum + Number(part.rows),
    0,
  );
  return withoutIndex * 10 <= readAlertBudget().rows
    ? 'arrival'
    : 'event_index_building';
}

/**
 * Decide which time this check uses. A rule that has started to use arrival
 * time keeps doing so while the table has the column and the index: going back
 * and forth could miss logs.
 */
export async function chooseTimeBasis(
  details: AlertDetails,
  client: ClickhouseClient,
  connectionId: string,
): Promise<AlertTimeBasis> {
  const possible = possibleTimeBasis(details);
  if (possible !== 'arrival' || !details.source) return possible;
  const { alert, previousMap, source } = details;
  const started = latestCheck(alert.id, previousMap)?.timeBasis === 'arrival';
  try {
    const basis = await tableTimeBasis(
      client,
      source.from,
      connectionId,
      started,
    );
    // A missed period is worked off by the time by which it was found. If the
    // rule changed meanwhile, both could count the same late log.
    if (basis === 'arrival' && !started) {
      const open = { alert: alert.id, finishedAt: { $exists: false } };
      if (await AlertGap.exists(open)) return 'event_catching_up';
    }
    return basis;
  } catch (error) {
    // The search limit also stops the question how many logs lack the index,
    // while there are more of them than one search may read.
    if (!started && isReadLimitError(error)) return 'event_index_building';
    // The check itself fails, is reported and is tried again when ClickHouse
    // does not answer. A rule on arrival time must not use event time for one
    // check meanwhile.
    logger.warn(
      { alertId: alert.id, error: serializeError(error) },
      'Could not see whether the log table is ready for arrival time',
    );
    return started ? 'arrival' : 'event_unknown';
  }
}

/** The same for a piece of a missed period. */
export async function chooseGapTimeBasis(
  { byArrival }: Pick<IAlertGap, 'byArrival'>,
  details: AlertDetails,
  client: ClickhouseClient,
  connectionId: string,
): Promise<AlertTimeBasis> {
  const possible = possibleTimeBasis(details);
  if (possible !== 'arrival' || !details.source) return possible;
  if (byArrival)
    return tableTimeBasis(client, details.source.from, connectionId, true);
  const basis = await chooseTimeBasis(details, client, connectionId);
  return basis === 'arrival' ? 'event_catching_up' : basis;
}

/** When the check that wrote this history read the logs. */
async function checkRanAt(alertId: string, windowEnd: Date): Promise<Date> {
  const history = await AlertHistory.findOne({
    alert: alertId,
    createdAt: windowEnd,
    state: { $ne: 'ERROR' },
    gap: { $exists: false },
  })
    .select('_id executionId')
    .lean();
  const run = history?.executionId
    ? await DetectionExecution.findById(history.executionId)
        .select('createdAt finishedAt failureCount')
        .lean()
    : null;
  // The query starts as soon as the run is recorded. A run that failed first
  // and succeeded later keeps its first date, so use its end instead.
  const at = run?.failureCount ? run.finishedAt : run?.createdAt;
  const ranAt = at ?? history?._id.getTimestamp() ?? windowEnd;
  return ranAt > windowEnd ? ranAt : windowEnd;
}

export async function getArrivalRange(
  details: AlertDetails,
  [from, to]: [Date, Date],
): Promise<ArrivalRange> {
  const previous = latestCheck(details.alert.id, details.previousMap);
  // After a long stop the range starts later than the last check ended, and
  // the last check did not read any of it.
  if (
    !previous ||
    previous.timeBasis === 'arrival' ||
    previous.createdAt.getTime() !== from.getTime()
  )
    return { from, to };
  return {
    from,
    to,
    alreadyCounted: {
      datedBefore: from,
      ranAt: await checkRanAt(details.alert.id, from),
    },
  };
}

/**
 * What a piece of a missed period reads. It is late by nature, and a late
 * search for all old logs passes the search limit, so it looks only at logs
 * that arrived soon after they were written.
 */
export async function getGapArrivalRange(
  gap: Pick<IAlertGap, 'alert' | 'from'>,
  [from, to]: [Date, Date],
): Promise<ArrivalRange> {
  const range: ArrivalRange = { from, to, only: 'prompt' };
  if (from.getTime() !== gap.from.getTime()) return range;
  // The last check before the period may still have used event time.
  const before = await AlertHistory.findOne({
    alert: gap.alert,
    createdAt: from,
    state: { $ne: 'ERROR' },
    gap: { $exists: false },
  })
    .select('timeBasis')
    .lean();
  if (!before || before.timeBasis === 'arrival') return range;
  return {
    ...range,
    alreadyCounted: {
      datedBefore: from,
      ranAt: await checkRanAt(gap.alert.toString(), from),
    },
  };
}

const nanoseconds = (date: Date) => `${date.getTime()}000000`;
/**
 * Logs written since, or before, a moment. The second half says the same again
 * in the form by which the table is sorted. Without it ClickHouse reads more
 * than twice as many rows in some searches.
 */
const writtenSince = (date: Date) => {
  const from = `fromUnixTimestamp64Milli(${date.getTime()})`;
  return `(${EVENT_COLUMN} >= ${from} AND toStartOfFiveMinutes(${EVENT_COLUMN}) >= toStartOfFiveMinutes(${from}))`;
};
const writtenBefore = (date: Date) => {
  const to = `fromUnixTimestamp64Milli(${date.getTime()})`;
  return `(${EVENT_COLUMN} < ${to} AND toStartOfFiveMinutes(${EVENT_COLUMN}) <= toStartOfFiveMinutes(${to}))`;
};

/** The SQL condition for the logs in a range. */
export function arrivalCondition({
  from,
  to,
  alreadyCounted,
  only,
}: ArrivalRange) {
  const before = `${ARRIVAL_COLUMN} < ${nanoseconds(to)}`;
  const arrived = alreadyCounted
    ? `${before} AND (${writtenSince(alreadyCounted.datedBefore)} OR ${ARRIVAL_COLUMN} >= ${nanoseconds(alreadyCounted.ranAt)})`
    : `${ARRIVAL_COLUMN} >= ${nanoseconds(from)} AND ${before}`;
  if (!only) return arrived;
  const lateBefore = `${ARRIVAL_AS_TIME} - toIntervalMillisecond(${LATE_AFTER_MS})`;
  return [
    arrived,
    ...(only === 'prompt'
      ? [
          // This says nothing new, but lets ClickHouse skip old logs.
          writtenSince(new Date(from.getTime() - LATE_AFTER_MS)),
          `${EVENT_COLUMN} >= ${lateBefore}`,
        ]
      : [
          writtenSince(only.writtenFrom),
          writtenBefore(only.writtenTo),
          `${EVENT_COLUMN} < ${lateBefore}`,
        ]),
  ].join(' AND ');
}

/** Make a chart query select and group logs by the time they arrived. */
export function withArrivalRange(
  config: ChartConfigWithOptDateRange,
  range: ArrivalRange,
): BuilderChartConfigWithOptDateRange {
  if (!isBuilderChartConfig(config) || !config.timestampValueExpression)
    throw new Error('Only chart and search queries can use arrival time');
  return {
    ...config,
    // The filter below replaces the usual one on event time.
    dateRange: undefined,
    // Logs from the change-over may have arrived before the window, but they
    // belong to its first bucket.
    timestampValueExpression: range.alreadyCounted
      ? `greatest(${ARRIVAL_AS_TIME}, fromUnixTimestamp64Milli(${range.from.getTime()}))`
      : ARRIVAL_AS_TIME,
    filters: [
      ...(config.filters ?? []),
      { type: 'sql', condition: arrivalCondition(range) },
    ],
  };
}

/**
 * The same range without late logs. When many old logs arrive together they lie
 * in very many blocks of the table, and looking for them passes the search
 * limit. That must not stop every rule on the table.
 */
export const withoutLateLogs = (range: ArrivalRange): ArrivalRange => ({
  ...range,
  only: 'prompt',
});

/** The part of a range that arrived between two moments. */
export const cutArrivalRange = (
  range: ArrivalRange,
  [from, to]: [Date, Date],
): ArrivalRange => ({
  ...range,
  from,
  to,
  // Logs from the change-over belong to the first part.
  alreadyCounted: from <= range.from ? range.alreadyCounted : undefined,
});

/**
 * Which late logs a check left out, or nothing if the index shows that there
 * were none. Then only the length of the range was the problem.
 */
export async function findUncheckedLogs(
  client: ClickhouseClient,
  from: { databaseName: string; tableName: string },
  connectionId: string,
  range: ArrivalRange,
): Promise<IUncheckedLogs | undefined> {
  const unchecked = {
    // At a change-over the check by event time covered what came before.
    arrivedFrom: range.alreadyCounted?.ranAt ?? range.from,
    arrivedTo: range.to,
    writtenBefore: new Date(range.to.getTime() - LATE_AFTER_MS),
  };
  if (unchecked.arrivedFrom >= unchecked.arrivedTo) return;
  const there = await mayHoldLogs(client, from, connectionId, unchecked);
  return there ? unchecked : undefined;
}

/** Ask the index only. If it does not know, there may be some. */
async function mayHoldLogs(
  client: ClickhouseClient,
  from: { databaseName: string; tableName: string },
  connectionId: string,
  unchecked: IUncheckedLogs,
): Promise<boolean> {
  try {
    const estimate = await client
      .query<'JSON'>({
        query: `EXPLAIN ESTIMATE SELECT sum(${ARRIVAL_COLUMN}) FROM {db:Identifier}.{table:Identifier} WHERE ${arrivalCondition({ from: unchecked.arrivedFrom, to: unchecked.arrivedTo })} AND ${writtenBefore(unchecked.writtenBefore)}`,
        query_params: { db: from.databaseName, table: from.tableName },
        connectionId,
        format: 'JSON',
      })
      .then(result => result.json<{ rows: string | number }>());
    return estimate.data.some(part => Number(part.rows) > 0);
  } catch (error) {
    // The estimate can pass the search limit too. Without an answer, say that
    // logs may have been left out.
    logger.info(
      { error: serializeError(error) },
      'Could not see whether a check left out late logs',
    );
    return true;
  }
}

/** Refuse to check a window that ClickHouse's clock has not safely passed. */
export async function assertWindowClosed(
  client: ClickhouseClient,
  connectionId: string,
  end: Date,
) {
  const { data } = await client
    .query<'JSON'>({
      query: 'SELECT toUnixTimestamp64Milli(now64(3)) AS now',
      connectionId,
      format: 'JSON',
    })
    .then(result => result.json<{ now: string | number }>());
  const now = Number(data[0]?.now);
  if (!(now >= end.getTime() + CLOCK_MARGIN_MS))
    throw new Error(
      `The clock of ClickHouse is behind the clock of ClickSec. This check would miss logs, so it did not run. Set both clocks to the same time.`,
    );
}
