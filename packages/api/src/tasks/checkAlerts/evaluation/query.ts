import { tryOptimizeConfigWithMaterializedView } from '@hyperdx/common-utils/dist/core/materializedViews';
import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import {
  isBuilderChartConfig,
  isRawSqlChartConfig,
} from '@hyperdx/common-utils/dist/guards';
import { AlertErrorType, SourceKind } from '@hyperdx/common-utils/dist/types';
import { performance } from 'perf_hooks';
import { serializeError } from 'serialize-error';

import {
  extractGroupKeyFromMapKey,
  getAlertKeyPrefix,
} from '@/tasks/checkAlerts/alertGroups';
import {
  type ArrivalRange,
  assertWindowClosed,
  cutArrivalRange,
  findUncheckedLogs,
  withoutLateLogs,
} from '@/tasks/checkAlerts/arrivalTime';
import { queryCorrelationCounts } from '@/tasks/checkAlerts/correlationRead';
import {
  clickHouseErrorCode,
  isReadLimitError,
} from '@/tasks/checkAlerts/errors';
import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import { searchInParts } from '@/tasks/checkAlerts/evaluation/parts';
import { getChartConfigFromAlert } from '@/tasks/checkAlerts/evaluationChartConfig';
import { makeQueryAlertError } from '@/tasks/checkAlerts/evaluationErrors';
import { alertQueryFailuresCounter } from '@/tasks/checkAlerts/evaluationMetrics';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import { computeAliasWithClauses } from '@/tasks/checkAlerts/savedSearchAliases';
import { recordOperationOutcome } from '@/utils/instrumentation';
import logger from '@/utils/logger';

type ChecksData = EvaluationQuery['checksData'];

/**
 * Count the logs of a check by arrival time. If that would pass the row or
 * byte limit, count once more without late logs, in parts if needed, and put on
 * record what was left out. Any other error, such as a time-out on a busy
 * server, fails the check.
 */
async function queryArrivedLogs(
  context: EvaluationContext,
  window: EvaluationWindow,
  arrivalRange: ArrivalRange,
  query: (config: EvaluationWindow['chartConfig']) => Promise<ChecksData>,
  inParts: boolean,
): Promise<ChecksData> {
  const { alert, clickhouseClient, connectionId, details, source } = context;
  const configFor = (range: ArrivalRange) => {
    const config = getChartConfigFromAlert(
      details,
      connectionId,
      window.dateRange,
      window.windowSizeInMins,
      range,
    );
    if (!config || !isBuilderChartConfig(config))
      throw new Error('Only chart and search queries can use arrival time');
    if (isBuilderChartConfig(window.chartConfig))
      config.with = window.chartConfig.with;
    return config;
  };
  const count = (range: ArrivalRange) =>
    inParts
      ? searchInParts(window.chartConfig, [range.from, range.to], part =>
          query(configFor(cutArrivalRange(range, part))),
        )
      : query(configFor(range));
  // The work on missed periods records itself which logs it leaves out.
  if (arrivalRange.only) return count(arrivalRange);
  try {
    return await query(window.chartConfig);
  } catch (error) {
    if (!source || !isReadLimitError(error)) throw error;
    const range = withoutLateLogs(arrivalRange);
    const checksData = await count(range);
    // Everything that follows, such as the samples in a message, must look at
    // the same logs as the count.
    window.arrivalRange = range;
    window.chartConfig = configFor(range);
    window.uncheckedLogs = await findUncheckedLogs(
      clickhouseClient,
      source.from,
      connectionId,
      range,
    );
    logger.warn(
      { alertId: alert.id, uncheckedLogs: window.uncheckedLogs },
      'Checked without late logs, because the search limit was passed',
    );
    return checksData;
  }
}

/**
 * Prepare the search of a check. Returns the function that runs it, so that
 * only the search itself is timed and counts as failed.
 */
export const prepareSearch = async (
  context: EvaluationContext,
  window: EvaluationWindow,
  {
    abortSignal,
    inParts = true,
  }: {
    abortSignal?: AbortSignal;
    /** Read a range that is too large in parts, if its values can be added. */
    inParts?: boolean;
  } = {},
) => {
  const { details, clickhouseClient, connectionId } = context;
  const { windowSizeInMins, dateRange, chartConfig } = window;
  const { alert, previousMap } = context;
  const { source } = context;
  const metadata = getMetadata(clickhouseClient);

  // For saved search alerts, the WHERE clause may reference aliased columns
  // from the saved search's select expression (e.g. `toString(Body) AS body`).
  // The alert query itself uses count(*), not the saved search's select,
  // so we render the saved search's select separately to discover aliases
  // and inject them as WITH clauses into the alert query.
  if (details.taskType === AlertTaskType.SAVED_SEARCH) {
    if (!isBuilderChartConfig(chartConfig)) {
      logger.error({
        chartConfig,
        message:
          'Found non-builder chart config for saved search alert, cannot compute WITH clauses',
      });
      throw new Error('Expected builder chart config for saved search alert');
    }
    try {
      const withClauses = await computeAliasWithClauses(
        details.savedSearch,
        details.source,
        metadata,
      );
      if (withClauses) {
        chartConfig.with = withClauses;
      }
    } catch (e) {
      logger.warn(
        { error: serializeError(e), alertId: alert.id },
        'Failed to compute alias WITH clauses for alert check',
      );
    }
  }

  // Optimize chart config with materialized views, if available.
  // materializedViews exists on Log and Trace sources.
  const mvSource =
    source?.kind === SourceKind.Log || source?.kind === SourceKind.Trace
      ? source
      : undefined;
  const optimizedChartConfig =
    isBuilderChartConfig(chartConfig) && mvSource?.materializedViews?.length
      ? await tryOptimizeConfigWithMaterializedView(
          chartConfig,
          metadata,
          clickhouseClient,
          undefined,
          mvSource,
        )
      : chartConfig;

  // Readonly = 2 means the query is readonly but can still specify query settings.
  // This is done only for Raw SQL configs because it carries a minor risk of conflict with
  // existing settings (which may have readonly = 1) and is not required for builder
  // chart configs, which are always rendered as select statements.
  const clickHouseSettings = isRawSqlChartConfig(optimizedChartConfig)
    ? { readonly: '2' }
    : {};

  const queryCounts = (config: typeof optimizedChartConfig) =>
    clickhouseClient.queryChartConfig({
      config,
      metadata,
      opts: {
        clickhouse_settings: clickHouseSettings,
        ...(abortSignal && { abort_signal: abortSignal }),
      },
      querySettings: source?.querySettings,
    });

  const search = async (): Promise<ChecksData> => {
    if (window.timeBasis === 'arrival')
      await assertWindowClosed(clickhouseClient, connectionId, dateRange[1]);
    return alert.correlation && details.taskType === AlertTaskType.SAVED_SEARCH
      ? await queryCorrelationCounts({
          teamId: alert.team.toString(),
          source: details.source,
          savedSearch: details.savedSearch,
          correlation: alert.correlation,
          dateRange,
          intervalMinutes: windowSizeInMins,
          client: clickhouseClient,
          connectionId,
          knownEntities: [...previousMap.keys()]
            .filter(key => key.startsWith(getAlertKeyPrefix(alert.id)))
            .map(key => extractGroupKeyFromMapKey(key, alert.id))
            .filter(group => group.startsWith('entity:') && group.length > 7)
            .map(group => group.slice(7)),
        })
      : window.arrivalRange
        ? await queryArrivedLogs(
            context,
            window,
            window.arrivalRange,
            queryCounts,
            inParts,
          )
        : // A summary table has its own steps of time, so read that at once.
          inParts && optimizedChartConfig === chartConfig
          ? await searchInParts(chartConfig, dateRange, part =>
              queryCounts({ ...chartConfig, dateRange: part }),
            )
          : await queryCounts(optimizedChartConfig);
  };
  return { metadata, optimizedChartConfig, search };
};

export const queryEvaluation = async (
  context: EvaluationContext,
  window: EvaluationWindow,
): Promise<EvaluationQuery | undefined> => {
  const {
    alert,
    clickhouseClient,
    alertProvider,
    evaluationAnalytics,
    execution,
  } = context;
  const { nowInMinsRoundDown, dateRange, chartConfig } = window;
  const { metadata, optimizedChartConfig, search } = await prepareSearch(
    context,
    window,
  );

  // Query for alert data. If the query fails, record the error and exit
  // without touching alert state or creating an AlertHistory.
  let checksData;
  const queryStartedAt = performance.now();
  try {
    checksData = await search();
    // SLO signal for alert data fetching (distinct from the end-to-end
    // evaluation SLI): did ClickHouse serve the alert query, and how fast.
    const queryDurationMs = performance.now() - queryStartedAt;
    evaluationAnalytics.queryDurationMs = Math.round(queryDurationMs);
    recordOperationOutcome({
      operation: 'alerts.query',
      outcome: 'success',
      durationMs: queryDurationMs,
      attributes: { alert_source: alert.source ?? 'unknown' },
    });
  } catch (e) {
    const queryDurationMs = performance.now() - queryStartedAt;
    // Time-to-failure — for QUERY_TIMEOUT this is roughly the configured
    // evaluation timeout.
    evaluationAnalytics.queryDurationMs = Math.round(queryDurationMs);
    recordOperationOutcome({
      operation: 'alerts.query',
      outcome: 'error',
      durationMs: queryDurationMs,
      attributes: { alert_source: alert.source ?? 'unknown' },
    });
    context.evalOutcome = 'error';
    const alertError = makeQueryAlertError(
      e,
      clickhouseClient.requestTimeoutMs,
    );
    alertQueryFailuresCounter.add(1, {
      error_type:
        alertError.type === AlertErrorType.QUERY_TIMEOUT
          ? 'timeout'
          : clickHouseErrorCode(e) === '202'
            ? 'admission'
            : clickHouseErrorCode(e) === '33'
              ? 'read'
              : 'error',
    });
    logger.error(
      {
        alertId: alert.id,
        errorType: alertError.type,
        error: serializeError(e),
      },
      'Alert query failed, skipping state/history update',
    );
    // Record the error on the alert and as an ERROR history row for this
    // window. ERROR rows are excluded from the due-ness gate and date-range
    // computation, so the failed window is still retried/backfilled.
    await alertProvider.recordAlertErrors(
      alert.id,
      [alertError],
      nowInMinsRoundDown,
      evaluationAnalytics,
      ...(execution ? [execution] : []),
    );
    return;
  }

  logger.info(
    {
      alertId: alert.id,
      chartConfig,
      optimizedChartConfig,
      checksData,
      checkStartTime: dateRange[0],
      checkEndTime: dateRange[1],
    },
    `Received alert metric [${alert.source} source]`,
  );

  return { metadata, checksData };
};
