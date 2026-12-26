import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import { addEventTimes } from '@/tasks/checkAlerts/evaluation/eventTimes';
import { finalizeTimeSeriesResults } from '@/tasks/checkAlerts/evaluation/finalize';
import { createEvaluationHistoryState } from '@/tasks/checkAlerts/evaluation/historyState';
import { createEvaluationNotifications } from '@/tasks/checkAlerts/evaluation/notifications';
import { evaluateScalarResult } from '@/tasks/checkAlerts/evaluation/scalar';
import { evaluateTimeSeriesBuckets } from '@/tasks/checkAlerts/evaluation/series';
import { getResponseMetadata } from '@/tasks/checkAlerts/evaluationResponse';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import logger from '@/utils/logger';

export const evaluateQueryResults = async (
  context: EvaluationContext,
  window: EvaluationWindow,
  query: EvaluationQuery,
) => {
  const historyState = createEvaluationHistoryState(context, window);
  const notifications = createEvaluationNotifications(
    context,
    window,
    query,
    historyState,
  );
  const { alert } = context;
  const meta = getResponseMetadata(
    window.chartConfig,
    query.checksData,
    context.details.taskType === AlertTaskType.SAVED_SEARCH
      ? '__hdx_value'
      : undefined,
  );
  if (!meta) {
    context.evalOutcome = 'error';
    logger.error({ alertId: alert.id }, 'Failed to get response metadata');
    return;
  }
  if (meta.type === 'single_value') {
    await evaluateScalarResult(
      context,
      window,
      query,
      historyState,
      notifications,
      meta,
    );
    return;
  }
  const expectedBuckets = evaluateTimeSeriesBuckets(
    context,
    window,
    query,
    historyState,
    meta,
  );
  await addEventTimes(context, window, query, historyState);
  await finalizeTimeSeriesResults(
    context,
    window,
    historyState,
    notifications,
    expectedBuckets,
  );
};
