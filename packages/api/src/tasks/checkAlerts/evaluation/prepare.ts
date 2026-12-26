import ms from 'ms';

import {
  alertHasGroupBy,
  getAlertKeyPrefix,
} from '@/tasks/checkAlerts/alertGroups';
import {
  ARRIVAL_SETTLE_MS,
  chooseTimeBasis,
  getArrivalRange,
} from '@/tasks/checkAlerts/arrivalTime';
import { planCheck } from '@/tasks/checkAlerts/catchUp/plan';
import type {
  EvaluationContext,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import { getChartConfigFromAlert } from '@/tasks/checkAlerts/evaluationChartConfig';
import { alertEvaluationsCounter } from '@/tasks/checkAlerts/evaluationMetrics';
import {
  getAlertEvaluationDateRange,
  getEvaluationStart,
  getScheduledWindowStart,
  normalizeScheduleOffsetMinutes,
  normalizeScheduleStartAt,
  shouldSkipAlertCheck,
} from '@/tasks/checkAlerts/evaluationSchedule';
import { assertTileIncidentHistory } from '@/tasks/checkAlerts/historyPersistence';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import logger from '@/utils/logger';

export const prepareEvaluation = async (
  context: EvaluationContext,
): Promise<EvaluationWindow | undefined> => {
  const { now, details, connectionId, alertProvider } = context;
  const { alert, previousMap } = context;
  if (details.taskType === AlertTaskType.SAVED_SEARCH && alert.query) {
    if (alert.query.sourceId && alert.query.sourceId !== details.source.id)
      throw new Error(
        'Detection Source changed; review the rule before evaluation',
      );
    Object.assign(details.savedSearch, alert.query);
  }
  const windowSizeInMins = ms(alert.interval) / 60000;
  const scheduleStartAt = normalizeScheduleStartAt({
    alertId: alert.id,
    scheduleStartAt: alert.scheduleStartAt,
  });
  if (scheduleStartAt != null && now < scheduleStartAt) {
    context.evalOutcome = 'skipped';
    alertEvaluationsCounter.add(1, { outcome: 'skipped_schedule' });
    logger.info(
      {
        alertId: alert.id,
        now,
        scheduleStartAt,
      },
      'Skipped alert check because scheduleStartAt is in the future',
    );
    return;
  }

  const scheduleOffsetMinutes = normalizeScheduleOffsetMinutes({
    alertId: alert.id,
    scheduleOffsetMinutes: alert.scheduleOffsetMinutes,
    windowSizeInMins,
  });
  if (scheduleStartAt != null && scheduleOffsetMinutes > 0) {
    logger.info(
      {
        alertId: alert.id,
        scheduleStartAt,
        scheduleOffsetMinutes,
      },
      'scheduleStartAt is set; scheduleOffsetMinutes is ignored for window alignment',
    );
  }
  const latestWindowEnd = (at: Date) =>
    getScheduledWindowStart(
      at,
      windowSizeInMins,
      scheduleOffsetMinutes,
      scheduleStartAt,
    );
  let nowInMinsRoundDown = latestWindowEnd(now);
  context.evaluationWindowStart = nowInMinsRoundDown;
  const hasGroupBy = alert.correlation != null || alertHasGroupBy(details);
  // Nothing is due for a rule that has already checked the newest window, so
  // do not ask ClickHouse which time it can use.
  const timeBasis = shouldSkipAlertCheck(
    details,
    hasGroupBy,
    nowInMinsRoundDown,
  )
    ? undefined
    : await chooseTimeBasis(details, context.clickhouseClient, connectionId);
  if (timeBasis === 'arrival') {
    // Give logs that are still being written time to land.
    nowInMinsRoundDown = latestWindowEnd(
      new Date(now.getTime() - ARRIVAL_SETTLE_MS),
    );
    context.evaluationWindowStart = nowInMinsRoundDown;
  }

  // Check if we should skip this alert check based on last evaluation time
  if (
    !timeBasis ||
    shouldSkipAlertCheck(details, hasGroupBy, nowInMinsRoundDown)
  ) {
    context.evalOutcome = 'skipped';
    alertEvaluationsCounter.add(1, { outcome: 'skipped_window' });
    logger.info(
      {
        windowSizeInMins,
        nowInMinsRoundDown,
        now,
        alertId: alert.id,
        hasGroupBy,
        scheduleOffsetMinutes,
        scheduleStartAt,
      },
      `Skipped to check alert since the time diff is still less than 1 window size`,
    );
    return;
  }

  if (details.taskType === AlertTaskType.TILE) {
    assertTileIncidentHistory(
      alert.state,
      [...previousMap.entries()]
        .filter(
          ([key]) =>
            key === alert.id || key.startsWith(getAlertKeyPrefix(alert.id)),
        )
        .map(([, history]) => history),
      alert.executionErrors,
      // Durable executions commit state and history in one transaction, so
      // missing history is older than the lookback, not a lost write.
      alertProvider.claimExecution != null && alert.channel?.type == null,
    );
  }

  const schedule = [
    details,
    hasGroupBy,
    nowInMinsRoundDown,
    windowSizeInMins,
    scheduleStartAt,
  ] as const;
  const { dateRange, missed } = alertProvider.claimExecution
    ? await planCheck(
        alert,
        [getEvaluationStart(...schedule), nowInMinsRoundDown],
        windowSizeInMins,
      )
    : { dateRange: getAlertEvaluationDateRange(...schedule), missed: [] };
  if (dateRange[0].getTime() >= dateRange[1].getTime()) {
    context.evalOutcome = 'skipped';
    alertEvaluationsCounter.add(1, { outcome: 'skipped_anchor' });
    logger.info(
      {
        alertId: alert.id,
        dateRange,
        nowInMinsRoundDown,
        scheduleStartAt,
      },
      'Skipped alert check because the anchored window has not fully elapsed yet',
    );
    return;
  }
  if (alertProvider.claimExecution) {
    const claim = await alertProvider.claimExecution(
      details,
      nowInMinsRoundDown,
      dateRange,
      connectionId,
      { missed },
    );
    if (!claim) {
      context.evalOutcome = 'skipped';
      alertEvaluationsCounter.add(1, { outcome: 'skipped_ownership' });
      return;
    }
    context.execution = claim;
  }

  const arrivalRange =
    timeBasis === 'arrival'
      ? await getArrivalRange(details, dateRange)
      : undefined;
  const chartConfig = getChartConfigFromAlert(
    details,
    connectionId,
    dateRange,
    windowSizeInMins,
    arrivalRange,
  );

  if (chartConfig == null) {
    context.evalOutcome = 'error';
    logger.error(
      {
        chartConfig,
        alertId: alert.id,
      },
      'Failed to build chart config',
    );
    throw new Error('Failed to build alert chart configuration');
  }

  return {
    windowSizeInMins,
    nowInMinsRoundDown,
    hasGroupBy,
    dateRange,
    chartConfig,
    timeBasis,
    arrivalRange,
  };
};
