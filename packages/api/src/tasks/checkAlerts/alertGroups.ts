import { createHash } from 'node:crypto';

import { objectHash } from '@hyperdx/common-utils/dist/core/utils';
import {
  isBuilderSavedChartConfig,
  isRawSqlSavedChartConfig,
} from '@hyperdx/common-utils/dist/guards';
import { DisplayType } from '@hyperdx/common-utils/dist/types';

import { AlertDetails, AlertTaskType } from '@/tasks/checkAlerts/providers';

/**
 * Determine if an alert has group-by behavior.
 * For saved search alerts, groupBy is on alert.groupBy.
 * For tile alerts, groupBy is on tile.config.groupBy.
 */
export const alertHasGroupBy = (details: AlertDetails): boolean => {
  const { alert } = details;
  if (alert.groupBy && alert.groupBy.length > 0) {
    return true;
  }
  if (
    details.taskType === AlertTaskType.TILE &&
    isBuilderSavedChartConfig(details.tile.config) &&
    details.tile.config.groupBy &&
    details.tile.config.groupBy.length > 0
  ) {
    return true;
  }

  // Without a reliable parser, it's difficult to tell if the raw sql contains a
  // group by (besides the group by on the interval), so we'll assume it might
  // in the case of time series charts, and assume it will not in the case of number charts.
  // Group name will just be blank if there are no group by values.
  if (
    details.taskType === AlertTaskType.TILE &&
    isRawSqlSavedChartConfig(details.tile.config)
  ) {
    return details.tile.config.displayType !== DisplayType.Number;
  }
  return false;
};

/**
 * How an alert groups its results, as one short text. Empty without groups. If
 * it changes, the old groups say nothing about the new ones.
 */
export const describeGrouping = (details: AlertDetails): string =>
  alertHasGroupBy(details)
    ? objectHash({
        alert: details.alert.groupBy || null,
        tile:
          (details.taskType === AlertTaskType.TILE &&
            isBuilderSavedChartConfig(details.tile.config) &&
            details.tile.config.groupBy) ||
          null,
      })
    : '';

// Use a delimiter that's unlikely to appear in alert IDs or group names
// MongoDB ObjectIds are hex strings (0-9, a-f), so pipes are safe
const ALERT_GROUP_DELIMITER = '||';

/**
 * Get the alert key prefix for filtering grouped alert histories.
 * Returns "alertId||" which is used to match all group keys for this alert.
 */
export const getAlertKeyPrefix = (alertId: string): string => {
  return `${alertId}${ALERT_GROUP_DELIMITER}`;
};

/**
 * Compute a composite map key for tracking alert history per group.
 * For non-grouped alerts, returns just the alertId.
 * For grouped alerts, returns "alertId||groupKey" to track per-group state.
 * Uses || as delimiter since it's unlikely to appear in alert IDs (MongoDB ObjectIds)
 * or in typical group key values.
 */
export const computeHistoryMapKey = (
  alertId: string,
  groupKey: string,
): string => {
  return groupKey ? `${getAlertKeyPrefix(alertId)}${groupKey}` : alertId;
};

/**
 * Extract the group key from a composite history map key.
 * Safely handles group names that may contain colons or other special characters
 * by using the alert ID prefix with the delimiter to identify the split point.
 */
export const extractGroupKeyFromMapKey = (
  mapKey: string,
  alertId: string,
): string => {
  const alertIdPrefix = getAlertKeyPrefix(alertId);
  return mapKey.startsWith(alertIdPrefix)
    ? mapKey.substring(alertIdPrefix.length)
    : '';
};

const MAX_GROUP_NAME = 512;
/** Half of a character that takes two places, such as an emoji. */
const HALF_AT_END = /[\uD800-\uDBFF]$/;
/**
 * A very long name is cut and given a short hash, so that a thousand of them
 * fit in one transaction. It stays the same on every check, also after it was
 * stored: the database would replace half a character with another one.
 */
export const shortenGroupName = (name: string): string =>
  name.length <= MAX_GROUP_NAME
    ? name
    : `${name.slice(0, MAX_GROUP_NAME).replace(HALF_AT_END, '')}… (${createHash('sha256').update(name).digest('hex').slice(0, 12)})`;
