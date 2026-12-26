import { AlertState } from '@hyperdx/common-utils/dist/types';

import { IS_LOCAL_MODE } from '@/config';
import { RULES_REFRESH_MS, useDetections } from '@/detections/api';
import { isMuted } from '@/detections/ruleRows';

export type NavCount = {
  text: string;
  /** Read out after the name of the page. */
  label: string;
  tone: 'danger' | 'neutral' | 'unknown';
};

/**
 * How many alerts are firing. This reads the list of detections and not the
 * list of alerts, which costs several times as much because it also returns
 * the last checks (measured for issue #116).
 */
export function useFiringCount(): NavCount | null {
  const { data, error } = useDetections({
    enabled: !IS_LOCAL_MODE,
    refetchInterval: RULES_REFRESH_MS,
  });

  // An empty place here would look as if nothing is firing.
  if (error) {
    return {
      text: '?',
      label: 'it is not known how many are firing',
      tone: 'unknown',
    };
  }
  if (data == null) return null;

  const firing = data.data.filter(
    rule => rule.enabled && rule.state === AlertState.ALERT,
  );
  const hasMore = data.total > data.data.length;
  if (firing.length === 0 && !hasMore) return null;
  const text = `${firing.length}${hasMore ? '+' : ''}`;
  return {
    text,
    label: hasMore
      ? `at least ${firing.length} firing`
      : `${firing.length} firing`,
    tone: firing.every(isMuted) ? 'neutral' : 'danger',
  };
}
