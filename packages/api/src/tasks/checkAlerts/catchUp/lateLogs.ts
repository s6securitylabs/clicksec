import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { serializeError } from 'serialize-error';

import type { IAlert } from '@/models/alert';
import AlertGap, { type IAlertGap, type ILateLogs } from '@/models/alertGap';
import AlertHistory from '@/models/alertHistory';
import type { Source } from '@/storage/sources';
import { shortenGroupName } from '@/tasks/checkAlerts/alertGroups';
import { doesExceedThreshold } from '@/tasks/checkAlerts/alertThreshold';
import type { GroupResult } from '@/tasks/checkAlerts/catchUp/evaluate';
import { shareOfLimit } from '@/tasks/checkAlerts/catchUp/pieceSize';
import {
  isQueryTimeoutError,
  isReadLimitError,
} from '@/tasks/checkAlerts/errors';
import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import { type Merge, partMerges } from '@/tasks/checkAlerts/evaluation/parts';
import { prepareSearch } from '@/tasks/checkAlerts/evaluation/query';
import { getChartConfigFromAlert } from '@/tasks/checkAlerts/evaluationChartConfig';
import {
  getResponseMetadata,
  parseAlertData,
} from '@/tasks/checkAlerts/evaluationResponse';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import logger from '@/utils/logger';

/** A slice smaller than the steps by which the table is sorted saves nothing. */
const MIN_SLICE_MS = 5 * 60_000;
/** Failures in a row before these logs stay unchecked. */
const MAX_FAILURES = 10;
/** More than this would make the record of the gap too large. */
const MAX_COUNTS = 5_000;

type Counts = ILateLogs['counts'];

const keyOf = ({ group, window }: Counts[number]) =>
  `${window.getTime()}:${group}`;

export function addCounts(known: Counts, more: Counts, merge: Merge): Counts {
  const all = new Map(known.map(count => [keyOf(count), { ...count }]));
  for (const count of more) {
    const before = all.get(keyOf(count));
    if (before) before.value = merge(before.value, count.value);
    else all.set(keyOf(count), { ...count });
  }
  return [...all.values()];
}

/** When the oldest log was written. ClickHouse knows it for each part. */
async function oldestLog(
  client: ClickhouseClient,
  { from }: Pick<Source, 'from'>,
  connectionId: string,
): Promise<Date> {
  const { data } = await client
    .query<'JSON'>({
      query:
        'SELECT toUnixTimestamp64Milli(min(Timestamp)) AS at FROM {db:Identifier}.{table:Identifier}',
      query_params: { db: from.databaseName, table: from.tableName },
      connectionId,
      format: 'JSON',
    })
    .then(result => result.json<{ at: string | number }>());
  return new Date(Number(data[0]?.at ?? 0));
}

function readCounts(
  { checksData }: Pick<EvaluationQuery, 'checksData'>,
  window: EvaluationWindow,
  isSearch: boolean,
): Counts {
  const meta = getResponseMetadata(
    window.chartConfig,
    checksData,
    isSearch ? '__hdx_value' : undefined,
  );
  if (meta?.type !== 'time_series')
    throw new Error('Failed to get response metadata');
  return checksData.data.flatMap(row => {
    const { value, extraFields } = parseAlertData(row, meta);
    if (value == null || !Number.isFinite(value)) return [];
    return {
      group: window.hasGroupBy
        ? shortenGroupName(
            extraFields.map(([name, v]) => `${name}:${v}`).join(', '),
          )
        : '',
      window: new Date(row[meta.timestampColumnName]),
      value,
    };
  });
}

/**
 * Count the next slice of late logs. `counted`: all are counted, so the
 * windows can be judged. `impossible`: these logs stay unchecked, and the
 * findings go on saying so. `waits`: try again in a later round.
 */
export async function countLateLogs(
  context: EvaluationContext,
  window: EvaluationWindow,
  gap: IAlertGap & { late: ILateLogs },
  { abortSignal, cutShort }: { abortSignal: AbortSignal; cutShort: boolean },
): Promise<'moved' | 'counted' | 'impossible' | 'waits' | 'cut_short'> {
  const { details, clickhouseClient, connectionId, source } = context;
  const { late, from, to } = gap;
  const merge = partMerges(window.chartConfig)?.at(-1);
  if (!merge || !source || window.timeBasis !== 'arrival') return 'impossible';
  const oldest = await oldestLog(clickhouseClient, source, connectionId);
  if (late.countedDownTo <= oldest) return 'counted';

  const writtenTo = late.countedDownTo;
  const writtenFrom = new Date(
    Math.max(writtenTo.getTime() - late.sliceMs, oldest.getTime()),
  );
  const arrivalRange = { from, to, only: { writtenFrom, writtenTo } };
  const chartConfig = getChartConfigFromAlert(
    details,
    connectionId,
    [from, to],
    window.windowSizeInMins,
    arrivalRange,
  );
  if (!chartConfig) return 'impossible';
  const slice = { ...window, arrivalRange, chartConfig };
  const { search } = await prepareSearch(context, slice, {
    abortSignal,
    inParts: false,
  });
  // The slice is counted only if no other worker counted it meanwhile.
  const save = (update: Partial<ILateLogs>, failures = 0) =>
    AlertGap.updateOne(
      { _id: gap._id, 'late.countedDownTo': late.countedDownTo },
      { $set: { late: { ...late, ...update }, failures } },
    );
  try {
    const checksData = await search();
    const counts = addCounts(
      late.counts,
      readCounts(
        { checksData },
        slice,
        details.taskType === AlertTaskType.SAVED_SEARCH,
      ),
      merge,
    );
    if (counts.length > MAX_COUNTS) return 'impossible';
    const share = shareOfLimit(checksData);
    await save({
      countedDownTo: writtenFrom,
      counts,
      sliceMs:
        share !== undefined && share < 0.25 ? late.sliceMs * 2 : late.sliceMs,
    });
  } catch (error) {
    const tooLarge = isReadLimitError(error);
    // With less time than a search normally has, a stop says nothing.
    const stopped = cutShort && abortSignal.aborted;
    const failures = gap.failures + (tooLarge || stopped ? 0 : 1);
    logger.warn(
      { alertId: gap.alert, gap: gap._id, error: serializeError(error) },
      'Some late logs could not be counted',
    );
    if ((tooLarge && late.sliceMs <= MIN_SLICE_MS) || failures >= MAX_FAILURES)
      return 'impossible';
    const smaller = tooLarge || stopped || isQueryTimeoutError(error);
    await save(
      smaller ? { sliceMs: Math.max(MIN_SLICE_MS, late.sliceMs / 2) } : {},
      failures,
    );
    if (stopped) return 'cut_short';
    if (!tooLarge) return 'waits';
  }
  return 'moved';
}

/**
 * Add the late logs to what the checks found, and judge those windows again.
 * Only windows in which the rule did not fire before, and does now, match.
 */
export function judgeLateLogs(
  alert: Pick<
    IAlert,
    'threshold' | 'thresholdMax' | 'thresholdType' | 'numConsecutiveWindows'
  >,
  known: Counts,
  late: Counts,
  merge: Merge,
  size: number,
): Map<string, GroupResult> {
  const inARow = Math.max(1, alert.numConsecutiveWindows ?? 1);
  const results = new Map<string, GroupResult>();
  for (const group of new Set(late.map(count => count.group))) {
    const valuesOf = (counts: Counts) =>
      new Map(
        counts
          .filter(count => count.group === group)
          .map(({ window, value }) => [window.getTime(), value]),
      );
    const before = valuesOf(known);
    const added = valuesOf(late);
    const total = new Map(
      [...before.keys(), ...added.keys()].map(at => {
        const [a, b] = [before.get(at), added.get(at)];
        return [
          at,
          a === undefined || b === undefined ? (a ?? b ?? 0) : merge(a, b),
        ];
      }),
    );
    const fires = (values: Map<number, number>, at: number) =>
      Array.from({ length: inARow }, (_, i) => values.get(at - i * size)).every(
        value => value !== undefined && doesExceedThreshold(alert, value),
      );
    const windows = [...total].sort(([a], [b]) => a - b);
    const toValue = ([at, count]: [number, number]) => ({
      startTime: new Date(at),
      count,
    });
    results.set(group, {
      values: windows.filter(([at]) => added.has(at)).map(toValue),
      matches: windows
        .filter(([at]) => fires(total, at) && !fires(before, at))
        .map(toValue),
      attributes: {},
    });
  }
  return results;
}

/** What the checks of these windows counted without the late logs. */
export async function countedOnTime(
  { alert, from, to }: Pick<IAlertGap, 'alert' | 'from' | 'to'>,
  border: number,
): Promise<Counts> {
  const [first, last] = [from.getTime() - border, to.getTime() + border];
  const findings = await AlertHistory.find({
    alert,
    state: { $ne: 'ERROR' },
    'lastValues.startTime': { $gte: new Date(first), $lt: new Date(last) },
  })
    .select('group lastValues')
    // A later finding about the same window knows more.
    .sort({ _id: 1 })
    .lean();
  return findings.flatMap(({ group = '', lastValues }) =>
    lastValues
      .filter(
        ({ startTime }) =>
          startTime.getTime() >= first && startTime.getTime() < last,
      )
      .map(({ startTime, count }) => ({
        group,
        window: startTime,
        value: count,
      })),
  );
}
