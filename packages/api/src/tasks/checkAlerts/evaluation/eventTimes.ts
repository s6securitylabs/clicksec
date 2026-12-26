import { isBuilderChartConfig } from '@hyperdx/common-utils/dist/guards';
import type { BuilderChartConfigWithOptDateRange } from '@hyperdx/common-utils/dist/types';
import { serializeError } from 'serialize-error';

import { AlertState } from '@/models/alert';
import { arrivalCondition } from '@/tasks/checkAlerts/arrivalTime';
import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import type { EvaluationHistoryState } from '@/tasks/checkAlerts/evaluation/historyState';
import type { LimitSearch } from '@/tasks/checkAlerts/evaluation/messageSearches';
import type { NotifiedLogs } from '@/tasks/checkAlerts/template';
import logger from '@/utils/logger';

const FIRST = '__clicksec_first_event';
const LAST = '__clicksec_last_event';
const LINK_LIMIT_MS = 31 * 24 * 60 * 60 * 1000;

/** Read the earliest and latest time written in the logs that a check counts. */
async function readEventTimes(
  context: EvaluationContext,
  { metadata }: EvaluationQuery,
  chartConfig: BuilderChartConfigWithOptDateRange,
  signal?: AbortSignal,
) {
  // A chart can count only some logs through a condition on its value.
  const counted = Array.isArray(chartConfig.select)
    ? chartConfig.select.at(-1)
    : undefined;
  const select = [
    { aggFn: 'min' as const, alias: FIRST },
    { aggFn: 'max' as const, alias: LAST },
  ].map(column => ({
    ...column,
    valueExpression: 'toUnixTimestamp64Milli(Timestamp)',
    aggCondition: counted?.aggCondition ?? '',
    aggConditionLanguage: counted?.aggConditionLanguage,
  }));
  const { data } = await context.clickhouseClient.queryChartConfig({
    config: {
      ...chartConfig,
      select,
      granularity: undefined,
      seriesReturnType: undefined,
    },
    metadata,
    opts: { abort_signal: signal },
    querySettings: context.source?.querySettings,
  });
  return data;
}

/**
 * For a rule that fires, record the earliest and latest time written in the
 * logs it counted. With late logs this differs from when they arrived. It is
 * extra information, so a failure here never stops the finding.
 */
export const addEventTimes = async (
  context: EvaluationContext,
  window: EvaluationWindow,
  query: EvaluationQuery,
  { histories }: EvaluationHistoryState,
) => {
  const { chartConfig, hasGroupBy, timeBasis } = window;
  if (
    timeBasis !== 'arrival' ||
    !isBuilderChartConfig(chartConfig) ||
    ![...histories.values()].some(({ state }) => state === AlertState.ALERT)
  )
    return;
  try {
    const data = await readEventTimes(context, query, chartConfig);
    for (const row of data) {
      const { [FIRST]: first, [LAST]: last, ...groupColumns } = row;
      const group = hasGroupBy
        ? Object.entries(groupColumns)
            .map(([name, value]) => `${name}:${value}`)
            .join(', ')
        : '';
      const history = histories.get(group);
      if (history?.state !== AlertState.ALERT || !Number(last)) continue;
      history.eventTimes = {
        first: new Date(Number(first)),
        last: new Date(Number(last)),
      };
    }
  } catch (error) {
    logger.warn(
      { alertId: context.alert.id, error: serializeError(error) },
      'Could not read the event times of a finding',
    );
  }
};

/**
 * For a notification: which logs its window counted, and the times written in
 * them. A search link can only select by those times.
 */
export const getNotifiedLogs = async (
  context: EvaluationContext,
  { arrivalRange, chartConfig, dateRange, uncheckedLogs }: EvaluationWindow,
  query: EvaluationQuery,
  [from, to]: [Date, Date],
  state: AlertState,
  limitSearch: LimitSearch,
): Promise<NotifiedLogs | undefined> => {
  if (!arrivalRange || !isBuilderChartConfig(chartConfig)) return;
  const condition = arrivalCondition({
    from,
    to,
    only: arrivalRange.only,
    // Logs from the change-over belong to the first bucket.
    ...(from <= dateRange[0] && {
      alreadyCounted: arrivalRange.alreadyCounted,
    }),
  });
  const logs: NotifiedLogs = { condition, uncheckedLogs };
  if (state !== AlertState.ALERT) return logs;
  try {
    const [row] = await limitSearch(signal =>
      readEventTimes(
        context,
        query,
        {
          ...chartConfig,
          groupBy: undefined,
          filters: [...(chartConfig.filters ?? []), { type: 'sql', condition }],
        },
        signal,
      ),
    );
    const [first, last] = [Number(row?.[FIRST]), Number(row?.[LAST])];
    if (!last) return logs;
    // One log with a wrong date must not make a link over many years.
    const written: [Date, Date] = [
      new Date(Math.max(first, from.getTime() - LINK_LIMIT_MS)),
      new Date(Math.min(last + 1, to.getTime() + LINK_LIMIT_MS)),
    ];
    return written[0] < from || written[1] > to
      ? {
          ...logs,
          linkRange: [
            new Date(Math.min(written[0].getTime(), from.getTime())),
            new Date(Math.max(written[1].getTime(), to.getTime())),
          ],
        }
      : logs;
  } catch (error) {
    logger.warn(
      { alertId: context.alert.id, error: serializeError(error) },
      'Could not read the event times for a notification',
    );
    return logs;
  }
};
