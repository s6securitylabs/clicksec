import {
  ALERT_INTERVAL_TO_MINUTES,
  type AlertInterval,
  AlertState,
  AlertThresholdType,
} from '@hyperdx/common-utils/dist/types';

import type { CaseFinding } from '@/cases/api';
import type { StateTone } from '@/components/StateBadge';
import { getNewestValue } from '@/detections/ruleStatus';
import { describeFiring, describeInterval } from '@/detections/ruleText';
import type { useSources } from '@/source';

const isInterval = (value?: string): value is AlertInterval =>
  value != null && Object.hasOwn(ALERT_INTERVAL_TO_MINUTES, value);

const getThresholdType = ({ ruleSnapshot }: CaseFinding) =>
  Object.values(AlertThresholdType).find(
    type => type === ruleSnapshot?.thresholdType,
  );

/** What the check found, as it was kept. Never guesses at what is missing. */
export function getFindingState(finding: CaseFinding): {
  label: string;
  tone: StateTone;
} {
  if (!finding.alertHistoryId) return { label: 'Added rule', tone: 'neutral' };
  switch (finding.state) {
    case AlertState.ALERT:
      return { label: 'Fired', tone: 'danger' };
    case AlertState.PENDING:
      return { label: 'Pending', tone: 'warning' };
    case AlertState.OK:
      return { label: 'Did not fire', tone: 'neutral' };
    case AlertState.INSUFFICIENT_DATA:
      return { label: 'No data', tone: 'unknown' };
    default:
      return { label: 'Result not kept', tone: 'unknown' };
  }
}

export const getFindingValue = (finding: CaseFinding) =>
  getNewestValue(finding.lastValues ?? [], getThresholdType(finding));

/** For example "in 5 min, fires at 20 or more". */
export function describeRule(finding: CaseFinding) {
  const { threshold, thresholdMax, interval } = finding.ruleSnapshot ?? {};
  const thresholdType = getThresholdType(finding);
  return {
    interval: isInterval(interval) ? describeInterval(interval) : undefined,
    firing:
      threshold != null && thresholdType
        ? describeFiring({ threshold, thresholdMax, thresholdType })
        : undefined,
  };
}

export function describeWindowsMet(finding: CaseFinding): string {
  const { counts } = finding;
  const needed = finding.ruleSnapshot?.numConsecutiveWindows ?? 1;
  const found =
    counts == null
      ? 'Not kept'
      : `${counts} time ${counts === 1 ? 'window' : 'windows'}`;
  return needed > 1 ? `${found}, needs ${needed} in a row to fire` : found;
}

export const hasFired = ({ alertHistoryId, state }: CaseFinding) =>
  alertHistoryId != null && state === AlertState.ALERT;

/**
 * A check only writes the message. Whether it arrived is on the page of the
 * rule, as it is sent later. Null when there was nothing to tell.
 */
export function describeMessage(finding: CaseFinding): string | null {
  // Such a rule holds back repeats, so an earlier message did go out.
  if (finding.suppressed) return 'Held back by a suppression rule';
  if (finding.fired) return 'Written by this check';
  if (finding.state != null && !hasFired(finding)) return null;
  return 'Not written by this check. An earlier one may have done it.';
}

type Sources = ReturnType<typeof useSources>['data'];

/** The same storage, signal and clock as when the rule was checked. */
export function hasSameSource(finding: CaseFinding, sources: Sources) {
  const source = sources?.find(({ id }) => id === finding.sourceId);
  const pinned = finding.sourceSnapshot;
  if (source == null || pinned == null) return false;
  const hasCorrelation =
    finding.correlationContext != null ||
    finding.ruleSnapshot?.correlation != null;
  return (
    source.connection === pinned.connectionId &&
    source.from.databaseName === pinned.databaseName &&
    source.from.tableName === pinned.tableName &&
    source.kind === pinned.kind &&
    (pinned.timestampValueExpression == null
      ? !hasCorrelation
      : source.timestampValueExpression === pinned.timestampValueExpression)
  );
}
