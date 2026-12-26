import {
  ALERT_INTERVAL_TO_MINUTES,
  type AlertInterval,
  AlertThresholdType,
} from '@hyperdx/common-utils/dist/types';

import type { RuleGroup, RuleStatus } from './ruleStatus';

export const STATUS_LABELS: Record<RuleStatus, string> = {
  firing: 'Firing',
  'no-data': 'No data',
  'check-failed': 'Check failed',
  'not-checked': 'Not checked',
  pending: 'Pending',
  ok: 'OK',
  off: 'Off',
};

export const GROUP_LABELS: Record<RuleGroup, string> = {
  firing: 'Firing',
  unknown: 'Unknown',
  pending: 'Pending',
  ok: 'OK',
  off: 'Off',
};

export const GROUP_HINTS: Record<RuleGroup, string> = {
  firing: 'The condition is met now',
  unknown: 'Not judged, so not OK',
  pending: 'The condition is met, but not for long enough to fire',
  ok: 'Checked, and the condition is not met',
  off: 'Turned off, so nothing is watching',
};

const numberFormat = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 2,
});

export const formatValue = (value: number) => numberFormat.format(value);

type Condition = {
  threshold: number;
  thresholdMax?: number;
  thresholdType: AlertThresholdType;
};

/** The condition as words, for example "20 or more" or "below 10,000". */
function describeCondition({
  threshold,
  thresholdMax,
  thresholdType,
}: Condition): string {
  const low = formatValue(threshold);
  const high = thresholdMax == null ? '?' : formatValue(thresholdMax);
  switch (thresholdType) {
    case AlertThresholdType.ABOVE:
      return `${low} or more`;
    case AlertThresholdType.ABOVE_EXCLUSIVE:
      return `above ${low}`;
    case AlertThresholdType.BELOW:
      return `below ${low}`;
    case AlertThresholdType.BELOW_OR_EQUAL:
      return `${low} or less`;
    case AlertThresholdType.EQUAL:
      return `exactly ${low}`;
    case AlertThresholdType.NOT_EQUAL:
      return `anything but ${low}`;
    case AlertThresholdType.BETWEEN:
      return `${low} to ${high}`;
    case AlertThresholdType.NOT_BETWEEN:
      return `outside ${low} to ${high}`;
  }
}

/** For example "fires at 20 or more" or "fires below 10,000". */
export function describeFiring(condition: Condition): string {
  const text = describeCondition(condition);
  return /^(above|below|outside)/.test(text)
    ? `fires ${text}`
    : `fires at ${text}`;
}

export function describeInterval(interval: AlertInterval): string {
  return describeMinutes(ALERT_INTERVAL_TO_MINUTES[interval]);
}

/** For example "35 min", "1 h 25 min" or "2 days". */
export function describeMinutes(total: number): string {
  const minutes = Math.max(0, Math.round(total));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48 && minutes !== 1440) {
    const rest = minutes % 60;
    return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
  }
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day' : `${days} days`;
}
