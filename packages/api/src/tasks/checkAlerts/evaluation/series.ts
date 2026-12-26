import { timeBucketByGranularity } from '@hyperdx/common-utils/dist/core/utils';

import { AlertState } from '@/models/alert';
import {
  computeHistoryMapKey,
  extractGroupKeyFromMapKey,
  getAlertKeyPrefix,
  shortenGroupName,
} from '@/tasks/checkAlerts/alertGroups';
import { doesExceedThreshold } from '@/tasks/checkAlerts/alertThreshold';
import type {
  EvaluationContext,
  EvaluationQuery,
  EvaluationWindow,
} from '@/tasks/checkAlerts/evaluation/context';
import type { EvaluationHistoryState } from '@/tasks/checkAlerts/evaluation/historyState';
import { alertEvaluationsCounter } from '@/tasks/checkAlerts/evaluationMetrics';
import {
  parseAlertData,
  type ResponseMetadata,
} from '@/tasks/checkAlerts/evaluationResponse';
import { AlertTaskType } from '@/tasks/checkAlerts/providers';
import logger from '@/utils/logger';

export const evaluateTimeSeriesBuckets = (
  context: EvaluationContext,
  window: EvaluationWindow,
  query: EvaluationQuery,
  historyState: EvaluationHistoryState,
  meta: Extract<ResponseMetadata, { type: 'time_series' }>,
) => {
  const { details, evaluationAnalytics, execution } = context;
  const { windowSizeInMins, hasGroupBy, dateRange } = window;
  const { checksData } = query;
  const {
    histories,
    latestAlertContext,
    hasOutstandingTileFiring,
    getOrCreateHistory,
    markMissingTileGroups,
    shouldFireBasedOnConsecutiveWindows,
  } = historyState;
  const { alert, previousMap } = context;
  // ── Time-series path (Line/StackedBar charts) ──
  const expectedBuckets = timeBucketByGranularity(
    dateRange[0],
    dateRange[1],
    `${windowSizeInMins} minute`,
  );
  // Count additional scheduled windows, not UTC chart buckets. A custom
  // anchor can split one evaluated window across two buckets without backfill.
  evaluationAnalytics.backfilledBuckets = Math.max(
    0,
    Math.ceil(
      (dateRange[1].getTime() - dateRange[0].getTime()) /
        (windowSizeInMins * 60000),
    ) - 1,
  );

  // Group data by time bucket (grouped alerts may have multiple entries per time bucket)
  const checkDataByBucket = new Map<
    number,
    Record<string, string | number>[]
  >();

  for (const checkData of checksData.data) {
    const bucketStart = new Date(checkData[meta.timestampColumnName]);
    if (!checkDataByBucket.has(bucketStart.getTime())) {
      checkDataByBucket.set(bucketStart.getTime(), []);
    }

    checkDataByBucket.get(bucketStart.getTime())!.push(checkData);
  }

  for (const bucketStart of expectedBuckets) {
    const dataForBucket = checkDataByBucket.get(bucketStart.getTime());

    // Handle case where no data is available for this bucket
    const bucketHasData = dataForBucket && dataForBucket.length > 0;
    if (!bucketHasData) {
      alertEvaluationsCounter.add(1, { outcome: 'empty_bucket' });
      logger.info(
        { alertId: alert.id, bucketStart },
        'No data returned from ClickHouse for time bucket',
      );

      if (details.taskType === AlertTaskType.TILE) {
        markMissingTileGroups(new Set());
        continue;
      }

      // A successful count query proves zero matches for each known group;
      // it also closes a breached bucket earlier in this same backfill.
      const groups = new Set(histories.keys());
      for (const key of previousMap.keys()) {
        if (key === alert.id || key.startsWith(getAlertKeyPrefix(alert.id)))
          groups.add(extractGroupKeyFromMapKey(key, alert.id));
      }
      if (!hasGroupBy || groups.size === 0) groups.add('');
      for (const group of groups) {
        const history = getOrCreateHistory(group);
        history.lastValues.push({ count: 0, startTime: bucketStart });
        if (doesExceedThreshold(alert, 0)) {
          history.counts += 1;
          if (shouldFireBasedOnConsecutiveWindows(group, bucketStart)) {
            history.state = AlertState.ALERT;
            if (!execution) history.fired = true;
            latestAlertContext.set(group, {
              value: 0,
              attributes: {},
              startTime: bucketStart,
            });
          } else {
            history.state = AlertState.PENDING;
          }
        } else {
          history.state = AlertState.OK;
          history.counts = 0;
        }
      }

      continue;
    }

    // We have at least one data point for this bucket

    // Track the worst-case state for each group in this bucket to prevent
    // a subsequent OK row in the SAME bucket from overwriting an ALERT row.
    const bucketEvaluations = new Map<
      string,
      { value: number; attributes: Record<string, string>; exceeds: boolean }
    >();
    const unusableGroups = new Set<string>();
    for (const checkData of dataForBucket) {
      const { value, extraFields } = parseAlertData(checkData, meta);

      const groupKey = hasGroupBy
        ? shortenGroupName(extraFields.map(([k, v]) => `${k}:${v}`).join(', '))
        : '';
      if (value == null || !Number.isFinite(value)) {
        unusableGroups.add(groupKey);
        continue;
      }
      const attributes = hasGroupBy ? Object.fromEntries(extraFields) : {};

      const exceeds = doesExceedThreshold(alert, value);

      const existing = bucketEvaluations.get(groupKey);
      if (!existing || !existing.exceeds || exceeds) {
        bucketEvaluations.set(groupKey, { value, attributes, exceeds });
      }
    }

    if (details.taskType === AlertTaskType.TILE) {
      markMissingTileGroups(new Set(bucketEvaluations.keys()), unusableGroups);
    } else {
      if (unusableGroups.size > 0)
        throw new Error(
          'Detection count query returned an unusable observation',
        );
      const known = new Set(histories.keys());
      for (const key of previousMap.keys()) {
        if (key === alert.id || key.startsWith(getAlertKeyPrefix(alert.id)))
          known.add(extractGroupKeyFromMapKey(key, alert.id));
      }
      for (const group of known) {
        if (!bucketEvaluations.has(group))
          bucketEvaluations.set(group, {
            value: 0,
            attributes: {},
            exceeds: doesExceedThreshold(alert, 0),
          });
      }
    }

    for (const [groupKey, evaluation] of bucketEvaluations.entries()) {
      const history = getOrCreateHistory(groupKey);

      if (evaluation.exceeds) {
        history.counts += 1;
        if (shouldFireBasedOnConsecutiveWindows(groupKey, bucketStart)) {
          history.state = AlertState.ALERT;
          if (!execution && details.taskType === AlertTaskType.SAVED_SEARCH)
            history.fired = true;
          latestAlertContext.set(groupKey, {
            value: evaluation.value,
            attributes: evaluation.attributes,
            startTime: bucketStart,
          });
        } else {
          if (details.taskType === AlertTaskType.TILE) {
            // Missing windows break breach evidence, but do not close an
            // outstanding firing when the series returns still breaching.
            history.state = hasOutstandingTileFiring(groupKey)
              ? AlertState.ALERT
              : AlertState.PENDING;
          } else {
            history.state = AlertState.PENDING;
            history.fired =
              previousMap.get(computeHistoryMapKey(alert.id, groupKey))
                ?.fired === true;
          }
        }
      } else {
        // If the threshold is not met, reset the state to OK.
        // This ensures that if a previous window in this evaluation triggered an ALERT,
        // a subsequent OK window correctly resolves it before the notification phase.
        history.state = AlertState.OK;
        history.counts = 0;
      }
      history.lastValues.push({
        count: evaluation.value,
        startTime: bucketStart,
      });
    }
  }

  return expectedBuckets;
};
