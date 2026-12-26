import { AlertState } from '@/models/alert';
import {
  computeHistoryMapKey,
  extractGroupKeyFromMapKey,
  getAlertKeyPrefix,
} from '@/tasks/checkAlerts/alertGroups';
import { doesExceedThreshold } from '@/tasks/checkAlerts/alertThreshold';
import type {
  EvaluationContext,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import type { EvaluationHistoryState } from '@/tasks/checkAlerts/evaluation/historyState';
import type { EvaluationNotifications } from '@/tasks/checkAlerts/evaluation/notifications';
import type { AggregatedAlertHistory } from '@/tasks/checkAlerts/evaluationHistories';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import logger from '@/utils/logger';

export const finalizeTimeSeriesResults = async (
  context: EvaluationContext,
  window: EvaluationWindow,
  historyState: EvaluationHistoryState,
  notifications: EvaluationNotifications,
  expectedBuckets: Date[],
) => {
  const {
    details,
    alertProvider,
    executionErrors,
    evaluationAnalytics,
    execution,
  } = context;
  const { hasGroupBy, dateRange } = window;
  const { histories, latestAlertContext, getOrCreateHistory } = historyState;
  const {
    trySendNotification,
    flushNotifications,
    sendNotificationIfResolved,
  } = notifications;
  const { alert, previousMap } = context;
  // Handle missing groups: If current check found no data, check if any previously alerting/pending groups need to be resolved
  // For group-by alerts, check if any previously alerting or pending groups are missing from current data
  if (
    details.taskType === AlertTaskType.SAVED_SEARCH &&
    hasGroupBy &&
    previousMap &&
    previousMap.size > 0
  ) {
    for (const [previousKey, previousHistory] of previousMap.entries()) {
      if (
        previousKey !== alert.id &&
        !previousKey.startsWith(getAlertKeyPrefix(alert.id))
      )
        continue;
      const groupKey = extractGroupKeyFromMapKey(previousKey, alert.id);

      // If this group was previously ALERT or PENDING but is missing from current data and would be resolved by a 0 value,
      // create an OK history for the group
      if (
        (previousHistory.state === AlertState.ALERT ||
          previousHistory.state === AlertState.PENDING) &&
        !histories.has(groupKey) &&
        !doesExceedThreshold(alert, 0)
      ) {
        logger.info(
          {
            alertId: alert.id,
            group: groupKey,
          },
          `Group "${groupKey}" is missing from current data but was previously ${previousHistory.state} - creating OK history`,
        );
        const history = getOrCreateHistory(groupKey);
        history.lastValues.push({ count: 0, startTime: expectedBuckets[0] });
      }
    }
  }

  // If no histories exist at all (no current data and no previous alerting groups), create a default OK history
  if (histories.size === 0) {
    getOrCreateHistory('');
  }

  // Check for state transitions and send notifications
  for (const [groupKey, history] of histories.entries()) {
    const previousKey = computeHistoryMapKey(alert.id, groupKey);
    let groupPrevious:
      | Pick<
          AggregatedAlertHistory,
          'state' | 'fired' | 'notificationOutstanding'
        >
      | undefined = previousMap.get(previousKey);

    const hitAlertThisRun = latestAlertContext.has(groupKey);

    // If it hit ALERT during this run, send the notification (re-notifying every tick if it continuously breaches)
    if (hitAlertThisRun) {
      const context = latestAlertContext.get(groupKey);
      if (context) {
        await trySendNotification({
          state: AlertState.ALERT,
          group: groupKey,
          totalCount: context.value,
          startTime: context.startTime,
          attributes: context.attributes,
        });

        // Inject a mock previous history so the resolve check below catches it
        // if the final state for this group is OK (i.e. it breached then resolved).
        groupPrevious = {
          ...(groupPrevious || {}),
          state: AlertState.ALERT,
          fired: true,
        };
      }
    }

    await sendNotificationIfResolved(groupPrevious, history, groupKey);
    // Tile fired records a successful firing path in this evaluation,
    // including a backfilled breach whose final bucket measured recovery.
    // State carries incident continuity; recovery cannot erase this send.
  }

  // Save all history records and update alert state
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
};
