import { AlertState } from '@/models/alert';
import { MAX_SUPPRESSION_WINDOW_MINUTES } from '@/models/suppressionRule';

export { MAX_SUPPRESSION_WINDOW_MINUTES };

export type SuppressionRuleInput = Readonly<{
  id: string;
  enabled: boolean;
  windowMinutes: number;
}>;

export type SuppressionDecision =
  | { suppress: false; reason: SuppressionReason }
  | { suppress: true; reason: 'within_window'; ruleId: string; until: Date };

export type SuppressionReason =
  | 'no_rule'
  | 'rule_disabled'
  | 'invalid_window'
  | 'not_a_firing'
  | 'error_state'
  | 'no_previous_firing'
  | 'window_elapsed'
  | 'clock_skew';

export type SuppressionContext = Readonly<{
  rule: SuppressionRuleInput | null;
  /** When this detection+group last actually notified, if ever. */
  lastFiredAt: Date | null;
  state: AlertState;
  now: Date;
}>;

const notSuppressed = (reason: SuppressionReason): SuppressionDecision => ({
  suppress: false,
  reason,
});

/**
 * Decide whether a notification should be suppressed.
 *
 * Deliberately pure: history in, decision out, so the whole matrix is testable
 * without Mongo or ClickHouse.
 *
 * Three things are never suppressed, because suppressing them would make a
 * broken or recovering system look healthy:
 *   - ERROR evaluations (the detection itself failed),
 *   - OK/resolution notifications (operators must learn a firing ended),
 *   - anything when the last firing appears to be in the future, which means
 *     clock skew or an out-of-order write rather than a real recent firing.
 *
 * This does NOT reimplement `numConsecutiveWindows` (fire only after N
 * violations) or the manual `silenced` mute. Those run before this and mean
 * different things.
 */
export const decideSuppression = (
  ctx: SuppressionContext,
): SuppressionDecision => {
  const { rule, lastFiredAt, state, now } = ctx;

  if (state === AlertState.ERROR) return notSuppressed('error_state');
  // Only a firing can be suppressed; resolutions always go out.
  if (state !== AlertState.ALERT) return notSuppressed('not_a_firing');
  if (rule == null) return notSuppressed('no_rule');
  if (!rule.enabled) return notSuppressed('rule_disabled');
  if (
    !Number.isFinite(rule.windowMinutes) ||
    !Number.isInteger(rule.windowMinutes) ||
    rule.windowMinutes <= 0 ||
    rule.windowMinutes > MAX_SUPPRESSION_WINDOW_MINUTES
  ) {
    return notSuppressed('invalid_window');
  }
  if (lastFiredAt == null) return notSuppressed('no_previous_firing');
  if (lastFiredAt.getTime() > now.getTime()) {
    return notSuppressed('clock_skew');
  }

  const until = new Date(
    lastFiredAt.getTime() + rule.windowMinutes * 60 * 1000,
  );
  if (until.getTime() <= now.getTime()) return notSuppressed('window_elapsed');

  return { suppress: true, reason: 'within_window', ruleId: rule.id, until };
};
