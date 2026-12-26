import mongoose from 'mongoose';

import { AlertState } from '@/models/alert';
import { IAlertHistory } from '@/models/alertHistory';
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
import { alertEvaluationsCounter } from '@/tasks/checkAlerts/evaluationMetrics';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import { setBusinessContext } from '@/utils/instrumentation';

export const createEvaluationHistoryState = (
  context: EvaluationContext,
  window: EvaluationWindow,
) => {
  const { details } = context;
  const { windowSizeInMins, nowInMinsRoundDown } = window;
  const { alert, previousMap, recentHistoryMap } = context;
  // Track state per group (or one history if no groupBy)
  const histories = new Map<string, IAlertHistory>();
  const latestAlertContext = new Map<
    string,
    { value: number; attributes: Record<string, string>; startTime: Date }
  >();

  // Tile ALERT state carries incident continuity; fired records this run's
  // notification, so a missing/returning window cannot become a send anchor.
  const hasOutstandingTileFiring = (groupKey: string) => {
    const previous = previousMap.get(computeHistoryMapKey(alert.id, groupKey));
    return (
      previous?.state === AlertState.ALERT ||
      (previous?.state === AlertState.PENDING && previous.fired === true) ||
      latestAlertContext.has(groupKey)
    );
  };

  // Helper to get or create history for a group
  const getOrCreateHistory = (groupKey: string): IAlertHistory => {
    if (!histories.has(groupKey)) {
      histories.set(groupKey, {
        alert: new mongoose.Types.ObjectId(alert.id),
        createdAt: nowInMinsRoundDown,
        state: AlertState.OK,
        counts: 0,
        lastValues: [],
        group: groupKey || undefined,
        timeBasis: window.timeBasis,
        uncheckedLogs: window.uncheckedLogs,
        ...(details.taskType === AlertTaskType.TILE && { fired: false }),
      });
    }
    return histories.get(groupKey)!;
  };

  // Missing telemetry is neither a measured zero nor a recovery. Hold an
  // outstanding firing open without re-notifying or inventing a sample.
  // A quiet/unknown series does not page without an explicit query result.
  const markMissingObservation = (groupKey: string) => {
    const history = getOrCreateHistory(groupKey);
    history.state = hasOutstandingTileFiring(groupKey)
      ? AlertState.ALERT
      : AlertState.INSUFFICIENT_DATA;
    history.counts = 0;
    setBusinessContext({ 'hyperdx.alerts.missing_observation': true });
    alertEvaluationsCounter.add(1, { outcome: 'missing_observation' });
  };

  const markMissingTileGroups = (
    observedGroups: Set<string>,
    unusableGroups = new Set<string>(),
  ) => {
    const groups = new Set([...histories.keys(), ...unusableGroups]);
    for (const key of previousMap.keys()) {
      if (key === alert.id || key.startsWith(getAlertKeyPrefix(alert.id))) {
        groups.add(extractGroupKeyFromMapKey(key, alert.id));
      }
    }
    if (observedGroups.size > 0 && !observedGroups.has('')) {
      // The empty-group insufficient row is a scheduling anchor when no
      // identities are known, not an expected identity to retain forever.
      const empty = histories.get('') ?? previousMap.get(alert.id);
      if (empty?.state === AlertState.INSUFFICIENT_DATA && !empty.fired) {
        groups.delete('');
        histories.delete('');
      }
    }
    if (groups.size === 0 && observedGroups.size === 0) groups.add('');
    for (const group of groups) {
      if (!observedGroups.has(group)) markMissingObservation(group);
    }
  };

  // Mark the window this notification belonged to as suppressed. The
  // evaluation is still written; only the notification was withheld.
  const markHistorySuppressed = (groupKey: string, ruleId: string) => {
    const history = getOrCreateHistory(groupKey);
    history.suppressed = true;
    history.suppressedBy = new mongoose.Types.ObjectId(ruleId);
  };

  const numWindowsToLookBack = alert.numConsecutiveWindows ?? 1;

  const shouldFireBasedOnConsecutiveWindows = (
    groupKey = '',
    bucketStart?: Date,
  ): boolean => {
    if (numWindowsToLookBack <= 1) return true;
    const intervalMs = windowSizeInMins * 60000;
    const windowEnd = bucketStart
      ? bucketStart.getTime() + intervalMs
      : nowInMinsRoundDown.getTime();
    const evidence = new Map<number, boolean>();
    const key = computeHistoryMapKey(alert.id, groupKey);
    for (const prior of recentHistoryMap?.get(key) ?? []) {
      evidence.set(
        prior.createdAt.getTime(),
        (prior.state === AlertState.ALERT ||
          prior.state === AlertState.PENDING) &&
          (details.taskType === AlertTaskType.SAVED_SEARCH ||
            prior.counts !== 0),
      );
    }
    // Samples from earlier buckets in this same backfill are real evidence.
    // A measured non-breach overrides a carried state for its exact window.
    for (const sample of histories.get(groupKey)?.lastValues ?? []) {
      evidence.set(
        sample.startTime.getTime() + intervalMs,
        Number.isFinite(sample.count) &&
          doesExceedThreshold(alert, sample.count),
      );
    }
    for (let offset = 1; offset < numWindowsToLookBack; offset++) {
      if (evidence.get(windowEnd - offset * intervalMs) !== true) return false;
    }
    return true;
  };

  return {
    histories,
    latestAlertContext,
    hasOutstandingTileFiring,
    getOrCreateHistory,
    markMissingObservation,
    markMissingTileGroups,
    markHistorySuppressed,
    shouldFireBasedOnConsecutiveWindows,
  };
};
export type EvaluationHistoryState = ReturnType<
  typeof createEvaluationHistoryState
>;
