import type { ResponseJSON } from '@hyperdx/common-utils/dist/clickhouse';
import {
  isBuilderChartConfig,
  isRawSqlChartConfig,
} from '@hyperdx/common-utils/dist/guards';
import type { ChartConfigWithOptDateRange } from '@hyperdx/common-utils/dist/types';

import { isReadLimitError } from '@/tasks/checkAlerts/errors';

type Row = Record<string, string | number>;
type Answer = ResponseJSON<Row>;
export type Merge = (a: number, b: number) => number;

/** The log tables are sorted by the time in steps of five minutes. */
const STEP_MS = 5 * 60_000;
/** All parts of one window together may take this long. */
const MAX_TOTAL_MS = 30_000;

const add: Merge = (a, b) => a + b;
const MERGES = new Map<string, Merge>([
  ['count', add],
  ['sum', add],
  ['min', Math.min],
  ['max', Math.max],
]);

/**
 * How to put the values of two parts of a window together, one function for
 * each value column. Nothing if that is impossible, as for an average or a
 * percentile, or unknown, as for SQL written by hand.
 */
export function partMerges(
  config: ChartConfigWithOptDateRange,
): Merge[] | undefined {
  if (
    isRawSqlChartConfig(config) ||
    !isBuilderChartConfig(config) ||
    !Array.isArray(config.select) ||
    config.metricTables ||
    config.having ||
    config.limit ||
    config.seriesReturnType === 'ratio'
  )
    return;
  const merges = config.select.map(({ aggFn, aggCondition }) =>
    // A part without a matching log gives 0 as its minimum or maximum.
    (aggFn === 'min' || aggFn === 'max') && aggCondition
      ? undefined
      : MERGES.get(aggFn ?? ''),
  );
  return merges.every(merge => merge !== undefined) ? merges : undefined;
}

/** Put the rows of the same window and group together. */
function mergeAnswers(answers: Answer[], merges: Merge[]): Answer {
  const [first] = answers;
  const names = (first.meta ?? []).map(({ name }) => name);
  const rows = new Map<string, Row>();
  for (const { data } of answers)
    for (const row of data) {
      // The value columns come first, then the group and the window.
      const key = JSON.stringify(
        names.slice(merges.length).map(name => row[name]),
      );
      const known = rows.get(key);
      if (!known) {
        rows.set(key, { ...row });
        continue;
      }
      merges.forEach((merge, i) => {
        const name = names[i];
        if (row[name] == null) return;
        known[name] =
          known[name] == null
            ? row[name]
            : merge(Number(known[name]), Number(row[name]));
      });
    }
  const total = (figure: 'rows_read' | 'bytes_read') =>
    answers.reduce(
      (sum, { statistics }) => sum + Number(statistics?.[figure] ?? 0),
      0,
    );
  return {
    ...first,
    data: [...rows.values()],
    rows: rows.size,
    ...(first.statistics && {
      statistics: {
        ...first.statistics,
        rows_read: total('rows_read'),
        bytes_read: total('bytes_read'),
      },
    }),
  };
}

/**
 * Run a search that may be too large. If it passes the row or byte limit, read
 * its time in parts that fit, one after the other, and add them up. The rule
 * is judged once, on the whole.
 */
export async function searchInParts(
  config: ChartConfigWithOptDateRange,
  range: [Date, Date],
  /** Search the logs of this part of the range. */
  search: (part: [Date, Date]) => Promise<Answer>,
): Promise<Answer> {
  try {
    return await search(range);
  } catch (error) {
    const merges = partMerges(config);
    if (!isReadLimitError(error) || !merges) throw error;
    const [start, end] = range.map(date => date.getTime());
    const deadline = performance.now() + MAX_TOTAL_MS;
    const half = (length: number) =>
      Math.max(STEP_MS, Math.ceil(length / 2 / STEP_MS) * STEP_MS);
    const answers: Answer[] = [];
    let length = half(end - start);
    let from = start;
    while (from < end) {
      if (performance.now() > deadline) throw error;
      const to = Math.min(from + length, end);
      try {
        answers.push(await search([new Date(from), new Date(to)]));
        from = to;
      } catch (partError) {
        if (!isReadLimitError(partError) || to - from <= STEP_MS)
          throw partError;
        length = half(to - from);
      }
    }
    return mergeAnswers(answers, merges);
  }
}
