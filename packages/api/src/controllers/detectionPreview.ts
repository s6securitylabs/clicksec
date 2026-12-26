import {
  ALERT_INTERVAL_TO_MINUTES,
  AlertThresholdType,
} from '@hyperdx/common-utils/dist/types';

import { AlertState } from '@/models/alert';
import { doesExceedThreshold } from '@/tasks/checkAlerts/index';

/** Bound on a preview request. Exceeding it is rejected, never truncated
 * silently — a silently shortened preview would answer a question the operator
 * did not ask. */
export const MAX_PREVIEW_WINDOWS = 200;
export const MAX_PREVIEW_EVENTS = 5000;

export type PreviewDetection = Readonly<{
  threshold: number;
  thresholdMax?: number;
  thresholdType: AlertThresholdType;
  numConsecutiveWindows?: number | null;
  /** Required: the consecutive-window rule is time-bounded, not index-bounded. */
  interval: keyof typeof ALERT_INTERVAL_TO_MINUTES;
}>;

/** One fixture window: a pre-aggregated count, optionally for a group key. */
export type PreviewWindow = Readonly<{
  startTime: string;
  value: number;
  group?: string;
}>;

/** One fixture event. Events are bucketed into windows by the detection's
 * interval before evaluation, so the operator supplies events rather than
 * having to pre-aggregate them. */
export type PreviewEvent = Readonly<{
  timestamp: string;
  group?: string;
}>;

export type PreviewWindowResult = Readonly<{
  startTime: string;
  group: string;
  value: number;
  exceededThreshold: boolean;
  wouldFire: boolean;
  state: AlertState;
}>;

export type PreviewResult = Readonly<{
  evaluated: number;
  wouldFireCount: number;
  windows: PreviewWindowResult[];
}>;

export class PreviewBoundsError extends Error {}

const intervalMs = (detection: PreviewDetection) =>
  ALERT_INTERVAL_TO_MINUTES[detection.interval] * 60 * 1000;

/**
 * Parse a fixture timestamp. Rejected rather than coerced: a non-parseable
 * timestamp previously sorted lexicographically and silently reordered the
 * sequence, which changes the consecutive-window result (P9-HIGH-01).
 */
const parseTime = (value: string, label: string): number => {
  const t = Date.parse(value);
  if (Number.isNaN(t)) {
    throw new PreviewBoundsError(
      `${label} "${value}" is not a parseable timestamp; use ISO-8601`,
    );
  }
  return t;
};

/**
 * Bucket fixture events into windows aligned to the detection's interval,
 * counting per group. This is what lets an operator supply *events* rather than
 * pre-computed counts (P9-HIGH-02).
 */
export const bucketEventsIntoWindows = (
  detection: PreviewDetection,
  events: readonly PreviewEvent[],
): PreviewWindow[] => {
  if (events.length > MAX_PREVIEW_EVENTS) {
    throw new PreviewBoundsError(
      `Preview accepts at most ${MAX_PREVIEW_EVENTS} events; received ${events.length}`,
    );
  }
  const size = intervalMs(detection);
  const counts = new Map<string, { start: number; group: string; n: number }>();
  for (const event of events) {
    const t = parseTime(event.timestamp, 'Event timestamp');
    const start = Math.floor(t / size) * size;
    const group = event.group ?? '';
    const key = `${start}::${group}`;
    const existing = counts.get(key);
    if (existing == null) counts.set(key, { start, group, n: 1 });
    else existing.n += 1;
  }
  return [...counts.values()]
    .sort((a, b) => a.start - b.start || a.group.localeCompare(b.group))
    .map(({ start, group, n }) => ({
      startTime: new Date(start).toISOString(),
      value: n,
      ...(group !== '' && { group }),
    }));
};

/**
 * Evaluate a draft detection against fixture windows.
 *
 * Threshold comparison reuses `doesExceedThreshold` from the real evaluation
 * loop, so preview and production cannot disagree about whether a value
 * breaches.
 *
 * The consecutive-window rule mirrors `shouldFireBasedOnConsecutiveWindows` in
 * `tasks/checkAlerts/index.ts`, which is **time-bounded**: production looks back
 * over `(M-1) x interval` and requires M-1 breaching windows *inside that span*
 * (`getConsecutiveWindowHistories`). An earlier version of this function used
 * array adjacency instead, so fixtures with gaps fired here and did not fire in
 * production (P9-HIGH-01). Windows outside the span do not count.
 *
 * Pure: no ClickHouse, no AlertHistory write, no notification. Preview cannot
 * reach a webhook because it never calls the notification path at all.
 */
export const previewDetection = (
  detection: PreviewDetection,
  windows: readonly PreviewWindow[],
): PreviewResult => {
  if (windows.length > MAX_PREVIEW_WINDOWS) {
    throw new PreviewBoundsError(
      `Preview accepts at most ${MAX_PREVIEW_WINDOWS} windows; received ${windows.length}`,
    );
  }

  const lookBack = detection.numConsecutiveWindows ?? 1;
  const size = intervalMs(detection);

  const byGroup = new Map<string, { at: number; w: PreviewWindow }[]>();
  for (const w of windows) {
    const key = w.group ?? '';
    const list = byGroup.get(key) ?? [];
    list.push({ at: parseTime(w.startTime, 'Window startTime'), w });
    byGroup.set(key, list);
  }

  const results: PreviewWindowResult[] = [];
  for (const [group, groupWindows] of byGroup) {
    const ordered = [...groupWindows].sort((a, b) => a.at - b.at);
    const breaching: number[] = [];
    for (const { at, w } of ordered) {
      const exceeded = doesExceedThreshold(detection, w.value);

      // Time-bounded lookback, matching production: only breaching windows
      // within (M-1) x interval before this window count.
      const earliest = at - (lookBack - 1) * size;
      const inSpan = breaching.filter(t => t >= earliest && t < at);
      const consecutiveSatisfied =
        lookBack <= 1 || inSpan.length >= lookBack - 1;

      if (exceeded) breaching.push(at);

      const wouldFire = exceeded && consecutiveSatisfied;
      results.push({
        startTime: w.startTime,
        group,
        value: w.value,
        exceededThreshold: exceeded,
        wouldFire,
        state: wouldFire
          ? AlertState.ALERT
          : exceeded
            ? AlertState.PENDING
            : AlertState.OK,
      });
    }
  }

  return {
    evaluated: windows.length,
    wouldFireCount: results.filter(r => r.wouldFire).length,
    windows: results,
  };
};

/** Evaluate a draft detection directly against fixture events. */
export const previewDetectionFromEvents = (
  detection: PreviewDetection,
  events: readonly PreviewEvent[],
): PreviewResult =>
  previewDetection(detection, bucketEventsIntoWindows(detection, events));
