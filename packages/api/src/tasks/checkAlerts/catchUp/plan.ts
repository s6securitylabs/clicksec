import { AlertErrorType } from '@hyperdx/common-utils/dist/types';

import type { IAlert } from '@/models/alert';
import { DETECTION_ENTITY_KIND } from '@/models/detectionVersionHistory';
import {
  type DetectionHistorySnapshot,
  isDetectionTombstone,
} from '@/models/versionHistory';
import { teamIdOf } from '@/storage/core';
import { listVersionsAfter } from '@/storage/versions';

const MINUTE = 60_000;
/** What a normal check may cover besides the newest window. */
const MAX_WINDOWS = 10;
const MAX_RANGE_MS = 60 * MINUTE;

type Period = { from: Date; to: Date };

const failedSearch = ({ executionErrors }: Pick<IAlert, 'executionErrors'>) =>
  executionErrors?.some(({ type }) =>
    [AlertErrorType.QUERY_ERROR, AlertErrorType.QUERY_TIMEOUT].includes(type),
  ) === true;

/** The times between two moments in which a person had switched a rule off. */
async function timesSwitchedOff(
  { id, team }: Pick<IAlert, 'id' | 'team'>,
  { from, to }: Period,
): Promise<Period[]> {
  const changes = await listVersionsAfter(
    teamIdOf(team),
    { kind: DETECTION_ENTITY_KIND, id },
    from,
  );
  const isOn = (snapshot: (typeof changes)[number]['before']) => {
    // The query above reads detections only.
    const rule = snapshot as DetectionHistorySnapshot;
    return !isDetectionTombstone(rule) && rule.enabled !== false;
  };
  const off: Period[] = [];
  let since = changes[0] && !isOn(changes[0].before) ? from : undefined;
  for (const { at, before, after } of changes) {
    if (isOn(before) && !isOn(after)) since ??= at;
    if (!isOn(before) && isOn(after)) {
      if (since) off.push({ from: since, to: at });
      since = undefined;
    }
  }
  // A rule that is off now is not checked, so this only happens when it was
  // switched off a moment ago.
  if (since) off.push({ from: since, to });
  return off;
}

/**
 * Decide what a normal check covers and which missed periods it leaves to
 * later pieces. The normal check always covers the newest window. It takes a
 * short stretch before it along, but only if the last check did not fail:
 * otherwise a failing window would make every following check longer.
 */
export async function planCheck(
  alert: IAlert,
  [start, end]: [Date, Date],
  windowSizeInMins: number,
): Promise<{ dateRange: [Date, Date]; missed: Period[] }> {
  const size = windowSizeInMins * MINUTE;
  const newest = new Date(end.getTime() - size);
  const length = end.getTime() - start.getTime();
  if (length <= size) return { dateRange: [start, end], missed: [] };

  // Windows that lie wholly in the time in which the rule was off do not count.
  const off = await timesSwitchedOff(alert, { from: start, to: end });
  const covered: Period[] = [];
  for (let to = newest.getTime(); to > start.getTime(); to -= size) {
    const from = Math.max(to - size, start.getTime());
    if (off.some(o => o.from.getTime() <= from && o.to.getTime() >= to))
      continue;
    const next = covered[0];
    if (next?.from.getTime() === to) next.from = new Date(from);
    else covered.unshift({ from: new Date(from), to: new Date(to) });
  }
  const short =
    length <= Math.min(MAX_WINDOWS * size, MAX_RANGE_MS) &&
    !failedSearch(alert);
  const [only] = covered;
  if (
    short &&
    covered.length === 1 &&
    only.from.getTime() === start.getTime() &&
    only.to.getTime() === newest.getTime()
  )
    return { dateRange: [start, end], missed: [] };
  return { dateRange: [newest, end], missed: covered };
}
