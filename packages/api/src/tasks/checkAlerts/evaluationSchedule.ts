import * as fns from 'date-fns';
import ms from 'ms';

import { IAlert } from '@/models/alert';
import { getAlertKeyPrefix } from '@/tasks/checkAlerts/alertGroups';
import { AlertDetails } from '@/tasks/checkAlerts/providers';
import { calcAlertDateRange, roundDownToXMinutes } from '@/tasks/util';
import logger from '@/utils/logger';

export const normalizeScheduleOffsetMinutes = ({
  alertId,
  scheduleOffsetMinutes,
  windowSizeInMins,
}: {
  alertId: string;
  scheduleOffsetMinutes: number | undefined;
  windowSizeInMins: number;
}) => {
  if (scheduleOffsetMinutes == null) {
    return 0;
  }

  if (!Number.isFinite(scheduleOffsetMinutes)) {
    return 0;
  }

  const normalized = Math.max(0, Math.floor(scheduleOffsetMinutes));
  if (normalized < windowSizeInMins) {
    return normalized;
  }

  const scheduleOffsetInMins = normalized % windowSizeInMins;
  logger.warn(
    {
      alertId,
      scheduleOffsetMinutes,
      normalizedScheduleOffsetMinutes: scheduleOffsetInMins,
      windowSizeInMins,
    },
    'scheduleOffsetMinutes is greater than or equal to the interval and was normalized',
  );
  return scheduleOffsetInMins;
};

export const normalizeScheduleStartAt = ({
  alertId,
  scheduleStartAt,
}: {
  alertId: string;
  scheduleStartAt: IAlert['scheduleStartAt'];
}) => {
  if (scheduleStartAt == null) {
    return undefined;
  }

  if (fns.isValid(scheduleStartAt)) {
    return scheduleStartAt;
  }

  logger.warn(
    {
      alertId,
      scheduleStartAt,
    },
    'Invalid scheduleStartAt value detected, ignoring start time schedule',
  );
  return undefined;
};

export const getScheduledWindowStart = (
  now: Date,
  windowSizeInMins: number,
  scheduleOffsetMinutes = 0,
  scheduleStartAt?: Date,
) => {
  if (scheduleStartAt != null) {
    const windowSizeMs = windowSizeInMins * 60 * 1000;
    const elapsedMs = Math.max(0, now.getTime() - scheduleStartAt.getTime());
    const windowCountSinceStart = Math.floor(elapsedMs / windowSizeMs);
    return new Date(
      scheduleStartAt.getTime() + windowCountSinceStart * windowSizeMs,
    );
  }

  if (scheduleOffsetMinutes <= 0) {
    return roundDownToXMinutes(windowSizeInMins)(now);
  }

  const shiftedNow = fns.subMinutes(now, scheduleOffsetMinutes);
  const roundedShiftedNow = roundDownToXMinutes(windowSizeInMins)(shiftedNow);
  return fns.addMinutes(roundedShiftedNow, scheduleOffsetMinutes);
};

/**
 * Compute the scheduled window start ("now rounded down to the window") for an
 * alert at the given time. This mirrors the computation inside processAlert so
 * that history fetched up-front (see getConsecutiveWindowHistories) lines up
 * exactly with the window processAlert evaluates.
 */
export const getAlertWindowStart = (alert: IAlert, now: Date): Date => {
  const windowSizeInMins = ms(alert.interval) / 60000;
  const scheduleStartAt = normalizeScheduleStartAt({
    alertId: alert.id,
    scheduleStartAt: alert.scheduleStartAt,
  });
  const scheduleOffsetMinutes = normalizeScheduleOffsetMinutes({
    alertId: alert.id,
    scheduleOffsetMinutes: alert.scheduleOffsetMinutes,
    windowSizeInMins,
  });
  return getScheduledWindowStart(
    now,
    windowSizeInMins,
    scheduleOffsetMinutes,
    scheduleStartAt,
  );
};

/** Determine if we should skip the alert check based on how recently it was last evaluated. */
export const shouldSkipAlertCheck = (
  details: AlertDetails,
  hasGroupBy: boolean,
  nowInMinsRoundDown: Date,
) => {
  const { alert, previousMap } = details;
  const alertKeyPrefix = getAlertKeyPrefix(alert.id);

  // Skip if ANY previous history for this alert was created in the current window
  return Array.from(previousMap.entries()).some(([key, history]) => {
    // For grouped alerts, check any key that starts with alertId prefix
    // or matches the bare alertId (empty group key case).
    // For non-grouped alerts, check exact match with alertId.
    const isMatchingKey = hasGroupBy
      ? key === alert.id || key.startsWith(alertKeyPrefix)
      : key === alert.id;

    return (
      isMatchingKey &&
      fns.getTime(history.createdAt) === fns.getTime(nowInMinsRoundDown)
    );
  });
};

/** The end of the newest window that was checked, or of the one before now. */
export const getEvaluationStart = (
  { alert, previousMap }: AlertDetails,
  hasGroupBy: boolean,
  nowInMinsRoundDown: Date,
  windowSizeInMins: number,
  scheduleStartAt?: Date,
) => {
  // Calculate date range for the query
  // Find the latest createdAt among all histories for this alert
  let previousCreatedAt: Date | undefined;
  if (hasGroupBy) {
    // For grouped alerts, find the latest createdAt among all groups.
    // Also check the bare alertId key for the empty group key case.
    const alertKeyPrefix = getAlertKeyPrefix(alert.id);
    for (const [key, history] of previousMap.entries()) {
      if (key === alert.id || key.startsWith(alertKeyPrefix)) {
        if (!previousCreatedAt || history.createdAt > previousCreatedAt) {
          previousCreatedAt = history.createdAt;
        }
      }
    }
  } else {
    // For non-grouped alerts, get the single history
    const previous = previousMap.get(alert.id);
    previousCreatedAt = previous?.createdAt;
  }
  // Findings are looked up for some days back only. The later one counts, as
  // an older release moves only the findings.
  if (
    alert.checkedTo &&
    alert.checkedTo <= nowInMinsRoundDown &&
    (!previousCreatedAt || alert.checkedTo > previousCreatedAt)
  )
    previousCreatedAt = alert.checkedTo;

  const rawStartTime = previousCreatedAt
    ? previousCreatedAt.getTime()
    : fns.subMinutes(nowInMinsRoundDown, windowSizeInMins).getTime();
  return new Date(
    scheduleStartAt == null
      ? rawStartTime
      : Math.max(rawStartTime, scheduleStartAt.getTime()),
  );
};

/** Get the date range for evaluating the alert, up to the look-back limit. */
export const getAlertEvaluationDateRange = (
  ...args: Parameters<typeof getEvaluationStart>
) => {
  const [, , nowInMinsRoundDown, windowSizeInMins] = args;
  return calcAlertDateRange(
    getEvaluationStart(...args).getTime(),
    nowInMinsRoundDown.getTime(),
    windowSizeInMins,
  );
};
