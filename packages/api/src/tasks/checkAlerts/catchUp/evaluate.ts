import { timeBucketByGranularity } from '@hyperdx/common-utils/dist/core/utils';

import type { IAlert } from '@/models/alert';
import type { IAlertHistory } from '@/models/alertHistory';
import { shortenGroupName } from '@/tasks/checkAlerts/alertGroups';
import { doesExceedThreshold } from '@/tasks/checkAlerts/alertThreshold';
import type { EvaluationQuery } from '@/tasks/checkAlerts/evaluation/context';
import {
  parseAlertData,
  type ResponseMetadata,
} from '@/tasks/checkAlerts/evaluationResponse';

type Value = { startTime: Date; count: number };
export type GroupResult = {
  /** The windows of the piece that have a value. */
  values: Value[];
  /** The windows in which the rule would have fired. */
  matches: Value[];
  attributes: Record<string, string>;
};

/** How many windows in a row, up to a moment, broke the limit in each group. */
export function countWindowsBefore(
  alert: Pick<IAlert, 'threshold' | 'thresholdMax' | 'thresholdType'>,
  findings: Pick<IAlertHistory, 'createdAt' | 'group' | 'lastValues'>[],
  until: Date,
  size: number,
  max: number,
): Map<string, number> {
  const breaks = new Map<string, Set<number>>();
  for (const { createdAt, group, lastValues } of findings)
    for (const { startTime, count } of lastValues)
      if (doesExceedThreshold(alert, count)) {
        const windows = breaks.get(group ?? '') ?? new Set();
        // The check of a chart with one value stores the end of its window.
        const start = Math.min(startTime.getTime(), createdAt.getTime() - size);
        windows.add(Math.floor((start - until.getTime()) / size));
        breaks.set(group ?? '', windows);
      }
  return new Map(
    [...breaks].map(([group, windows]) => {
      let run = 0;
      while (run < max && windows.has(-1 - run)) run++;
      return [group, run];
    }),
  );
}

/**
 * Judge every window of a piece as a check on time would have done. A rule
 * that needs several windows in a row also reads some windows before the
 * piece, and after the end of the gap, because a run can cross both borders.
 */
export function evaluatePiece({
  alert,
  meta,
  rows,
  read: [readFrom, readTo],
  piece: [from, to],
  windowSizeInMins,
  hasGroupBy,
  missingIsZero,
  runBefore,
}: {
  alert: Pick<
    IAlert,
    'threshold' | 'thresholdMax' | 'thresholdType' | 'numConsecutiveWindows'
  >;
  meta: ResponseMetadata;
  rows: EvaluationQuery['checksData']['data'];
  read: [Date, Date];
  piece: [Date, Date];
  windowSizeInMins: number;
  hasGroupBy: boolean;
  /** A search that finds nothing counted 0. A chart gives no value at all. */
  missingIsZero: boolean;
  /** Matching windows of each group just before the piece, if it does not read them. */
  runBefore?: Map<string, number>;
}): Map<string, GroupResult> {
  const windows =
    meta.type === 'single_value'
      ? [readFrom]
      : timeBucketByGranularity(readFrom, readTo, `${windowSizeInMins} minute`);
  const groups = new Map<
    string,
    { attributes: Record<string, string>; counts: Map<number, number> }
  >();
  if (!hasGroupBy) groups.set('', { attributes: {}, counts: new Map() });
  for (const row of rows) {
    const { value, extraFields } = parseAlertData(row, meta);
    if (value == null || !Number.isFinite(value)) continue;
    const name = hasGroupBy
      ? shortenGroupName(extraFields.map(([k, v]) => `${k}:${v}`).join(', '))
      : '';
    const group = groups.get(name) ?? {
      attributes: Object.fromEntries(extraFields),
      counts: new Map<number, number>(),
    };
    groups.set(name, group);
    const at =
      meta.type === 'single_value'
        ? readFrom.getTime()
        : new Date(row[meta.timestampColumnName]).getTime();
    // With several rows for one window, one that breaks the limit counts.
    const known = group.counts.get(at);
    if (known === undefined || !doesExceedThreshold(alert, known))
      group.counts.set(at, value);
  }

  const inARow = Math.max(1, alert.numConsecutiveWindows ?? 1);
  const results = new Map<string, GroupResult>();
  for (const [name, { attributes, counts }] of groups) {
    const result: GroupResult = { values: [], matches: [], attributes };
    let run = runBefore?.get(name) ?? 0;
    for (const startTime of windows) {
      const count =
        counts.get(startTime.getTime()) ?? (missingIsZero ? 0 : undefined);
      const breaks = count !== undefined && doesExceedThreshold(alert, count);
      run = breaks ? run + 1 : 0;
      if (count === undefined) continue;
      const end = startTime.getTime() + windowSizeInMins * 60_000;
      if (startTime < to && end > from.getTime())
        result.values.push({ startTime, count });
      if (run >= inARow && end > from.getTime())
        result.matches.push({ startTime, count });
    }
    results.set(name, result);
  }
  return results;
}
