import {
  ALERT_INTERVAL_TO_MINUTES,
  AlertErrorType,
  type AlertHistory,
  type AlertInterval,
  AlertState,
  AlertThresholdType,
} from '@hyperdx/common-utils/dist/types';

/** How many checks the alert list returns for each rule. */
export const CHECKS_SHOWN = 20;

/**
 * What a rule says right now. `no-data`, `check-failed` and `not-checked` all
 * mean that nobody knows, so they must never be shown as healthy.
 */
export type RuleStatus =
  | 'firing'
  | 'no-data'
  | 'check-failed'
  | 'not-checked'
  | 'pending'
  | 'ok'
  | 'off';

export type RuleGroup = 'firing' | 'unknown' | 'pending' | 'ok' | 'off';

/** The order in which rules need attention. */
export const RULE_GROUPS: readonly RuleGroup[] = [
  'firing',
  'unknown',
  'pending',
  'ok',
  'off',
];

export function groupOf(status: RuleStatus): RuleGroup {
  switch (status) {
    case 'no-data':
    case 'check-failed':
    case 'not-checked':
      return 'unknown';
    default:
      return status;
  }
}

export type RuleStateInput = {
  enabled?: boolean;
  state?: string;
  interval: AlertInterval;
  executionErrors?: { type?: string; message: string }[];
  /** Newest first. Leave it out when the checks could not be loaded. */
  history?: AlertHistory[];
};

/** Start of the message the API stores while it holds a rule back. */
const PAUSED_MESSAGE = 'Evaluation is paused';

const isDeliveryError = (error: { type?: string }) =>
  error.type === AlertErrorType.WEBHOOK_ERROR;

/** Errors that mean the rule was not judged, as opposed to not delivered. */
const stopsChecks = (error: { type?: string; message: string }) =>
  !isDeliveryError(error) || error.message.startsWith(PAUSED_MESSAGE);

/** True when this check could not be carried out. */
export function isFailedCheck(check: AlertHistory): boolean {
  if (check.state !== AlertState.ERROR) return false;
  // A check that worked but whose notification failed is stored as an error too.
  return !(check.errors?.length && check.errors.every(isDeliveryError));
}

/**
 * A rule is checked once per interval. Two missed turns, and a little time for
 * the check itself, mean that its last result can no longer be trusted.
 */
export function isOverdue(
  history: AlertHistory[],
  interval: AlertInterval,
  now: number,
): boolean {
  const last = history[0];
  if (last == null) return true;
  const allowedMinutes = 2 * ALERT_INTERVAL_TO_MINUTES[interval] + 5;
  return now - new Date(last.createdAt).getTime() > allowedMinutes * 60_000;
}

export function getRuleStatus(rule: RuleStateInput, now: number): RuleStatus {
  if (rule.enabled === false || rule.state === AlertState.DISABLED) {
    return 'off';
  }
  // A firing rule stays at the top even if the checks after it went wrong.
  if (rule.state === AlertState.ALERT) return 'firing';

  const last = rule.history?.[0];
  if (
    rule.executionErrors?.some(stopsChecks) ||
    (last != null && isFailedCheck(last))
  ) {
    return 'check-failed';
  }
  if (rule.history != null && isOverdue(rule.history, rule.interval, now)) {
    return 'not-checked';
  }
  switch (rule.state) {
    case AlertState.OK:
      return 'ok';
    case AlertState.PENDING:
      return 'pending';
    case AlertState.INSUFFICIENT_DATA:
      return 'no-data';
    default:
      return 'not-checked';
  }
}

/**
 * True when nobody can be sure that the newest message arrived. The API reads
 * that from the messages; the errors come from the last check, which also knows
 * a channel that is missing.
 */
export function isUndelivered(rule: {
  undelivered?: boolean;
  executionErrors?: RuleStateInput['executionErrors'];
}): boolean {
  return (
    rule.undelivered === true ||
    (rule.executionErrors?.some(isDeliveryError) ?? false)
  );
}

/** The value of the newest check, or undefined when there is none. */
export function getLatestValue(
  history: AlertHistory[],
  thresholdType: AlertThresholdType,
): number | undefined {
  return getNewestValue(history[0]?.lastValues ?? [], thresholdType);
}

export function getNewestValue(
  values: { startTime: string; count: number }[],
  thresholdType?: AlertThresholdType,
): number | undefined {
  if (values.length === 0) return undefined;
  // Values are sorted by time, and a rule with groups has several for the last
  // one. Show the group closest to firing.
  const newest = values[values.length - 1].startTime;
  const counts = values.filter(v => v.startTime === newest).map(v => v.count);
  const lowFires =
    thresholdType === AlertThresholdType.BELOW ||
    thresholdType === AlertThresholdType.BELOW_OR_EQUAL;
  return lowFires ? Math.min(...counts) : Math.max(...counts);
}

export type Streak = {
  checks: number;
  /** Time of the first check in the streak. */
  since: string;
  /** True when every check we have is in the streak, so it may be longer. */
  atLeast: boolean;
};

/** The unbroken run of newest checks for which `matches` holds. */
function getStreak(
  history: AlertHistory[],
  matches: (check: AlertHistory) => boolean,
): Streak | undefined {
  const end = history.findIndex(check => !matches(check));
  const checks = end === -1 ? history.length : end;
  if (checks === 0) return undefined;
  return {
    checks,
    since: history[checks - 1].createdAt,
    atLeast: end === -1 && history.length >= CHECKS_SHOWN,
  };
}

export function getStatusStreak(
  status: RuleStatus,
  history: AlertHistory[],
): Streak | undefined {
  switch (status) {
    case 'firing':
      return getStreak(
        history,
        check =>
          check.state === AlertState.ALERT ||
          // Stored as an error only because its message was not delivered.
          (check.state === AlertState.ERROR && !isFailedCheck(check)),
      );
    case 'pending':
      return getStreak(history, check => check.state === AlertState.PENDING);
    case 'no-data':
      return getStreak(
        history,
        check => check.state === AlertState.INSUFFICIENT_DATA,
      );
    case 'check-failed':
      return getStreak(history, isFailedCheck);
    default:
      return undefined;
  }
}
