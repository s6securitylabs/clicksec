import { AlertState } from '@/models/alert';
import { computeHistoryMapKey } from '@/tasks/checkAlerts/alertGroups';
import { doesExceedThreshold } from '@/tasks/checkAlerts/alertThreshold';
import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import type { EvaluationHistoryState } from '@/tasks/checkAlerts/evaluation/historyState';
import type { EvaluationNotifications } from '@/tasks/checkAlerts/evaluation/notifications';
import {
  parseAlertData,
  type ResponseMetadata,
} from '@/tasks/checkAlerts/evaluationResponse';

export const evaluateScalarResult = async (
  context: EvaluationContext,
  window: EvaluationWindow,
  query: EvaluationQuery,
  historyState: EvaluationHistoryState,
  notifications: EvaluationNotifications,
  meta: Extract<ResponseMetadata, { type: 'single_value' }>,
) => {
  const { alertProvider, executionErrors, evaluationAnalytics, execution } =
    context;
  const { dateRange } = window;
  const { checksData } = query;
  const {
    histories,
    hasOutstandingTileFiring,
    getOrCreateHistory,
    markMissingObservation,
    shouldFireBasedOnConsecutiveWindows,
  } = historyState;
  const {
    trySendNotification,
    flushNotifications,
    sendNotificationIfResolved,
  } = notifications;
  const { alert, previousMap } = context;
  // Use the date range end as the alert timestamp.
  const alertTimestamp = dateRange[1];
  const history = getOrCreateHistory('');

  // The value is taken from the last numeric column of the first row.
  // No row or an unusable aggregate is not an observed zero.
  const value =
    checksData.data.length > 0
      ? parseAlertData(checksData.data[0], meta).value
      : null;

  const previous = previousMap.get(computeHistoryMapKey(alert.id, ''));
  if (value == null || !Number.isFinite(value)) {
    markMissingObservation('');
  } else {
    history.lastValues.push({ count: value, startTime: alertTimestamp });
    if (doesExceedThreshold(alert, value)) {
      history.counts += 1;
      if (shouldFireBasedOnConsecutiveWindows()) {
        history.state = AlertState.ALERT;
        await trySendNotification({
          state: AlertState.ALERT,
          group: '',
          totalCount: value,
          startTime: dateRange[0],
          endTime: dateRange[1],
        });
      } else {
        history.state = hasOutstandingTileFiring('')
          ? AlertState.ALERT
          : AlertState.PENDING;
      }
    }
  }

  // Auto-resolve
  await sendNotificationIfResolved(previous, history, '', dateRange);
  if (history.state === AlertState.OK) history.fired = false;

  // Single-value evaluations always cover exactly the current window.
  evaluationAnalytics.backfilledBuckets = 0;
  const historyRecords = Array.from(histories.values());
  for (const record of historyRecords) {
    record.analytics = evaluationAnalytics;
  }
  await flushNotifications(historyRecords);
  await alertProvider.updateAlertState(
    alert.id,
    historyRecords,
    executionErrors,
    dateRange,
    ...(execution ? [execution] : []),
  );
  return;
};
