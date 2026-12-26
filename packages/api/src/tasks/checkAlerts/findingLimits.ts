import { AlertState, type IAlertError } from '@/models/alert';
import type { IAlertHistory } from '@/models/alertHistory';

// A check must never fail because it found too much. MongoDB refuses a
// transaction that does not fit in its cache, so what one check saves has a
// limit, and above it the least important parts are left out.

export const MAX_GROUPS = 1000;
export const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_TEXT = 500;

/** What a check could not keep. */
export interface Shortened {
  /** Groups without a finding of their own. */
  groups: number;
  /** Only the newest value of each group was kept, and long errors were cut. */
  values: boolean;
}

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export const cutErrorText = (errors: IAlertError[]) =>
  errors.map(error => ({
    ...error,
    message: error.message.slice(0, MAX_ERROR_TEXT),
  }));

/**
 * The findings to save, most important first: those with an open problem, then
 * those that fire, the worst first. Cuts the findings themselves.
 */
export function limitFindings(
  findings: IAlertHistory[],
  hasOpenProblem: (group: string) => boolean,
  severity: (group: string) => number | null,
): {
  kept: IAlertHistory[];
  dropped: IAlertHistory[];
  shortened: Shortened | null;
} {
  let kept = findings;
  let dropped: IAlertHistory[] = [];
  if (findings.length > MAX_GROUPS) {
    const rank = findings.map(finding => {
      const group = finding.group ?? '';
      const worse = severity(group);
      const order = hasOpenProblem(group)
        ? 0
        : worse != null
          ? 1
          : finding.state === AlertState.OK
            ? 3
            : 2;
      return { finding, order, worse: worse ?? 0 };
    });
    rank.sort((a, b) => a.order - b.order || b.worse - a.worse);
    const ordered = rank.map(({ finding }) => finding);
    kept = ordered.slice(0, MAX_GROUPS);
    dropped = ordered.slice(MAX_GROUPS);
  }
  const tooLarge = sizeOf(kept) > MAX_BYTES;
  if (tooLarge) {
    for (const finding of kept)
      if (finding.errors) finding.errors = cutErrorText(finding.errors);
    if (sizeOf(kept) > MAX_BYTES)
      for (const finding of kept)
        finding.lastValues = finding.lastValues.slice(-1);
  }
  // The finding without a group only says that the check ran.
  const groups = dropped.filter(({ group }) => group).length;
  return {
    kept,
    dropped,
    shortened: tooLarge || groups > 0 ? { groups, values: tooLarge } : null,
  };
}
