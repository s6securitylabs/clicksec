import type { AlertHistory } from '@hyperdx/common-utils/dist/types';

/** The rule's own search or dashboard, set to the time that a check covered. */
export function getCheckUrl(
  check: AlertHistory,
  alertUrl?: string,
): string | null {
  if (!alertUrl || !check.lastValues?.[0]?.startTime) return null;

  const to = new Date(check.createdAt).getTime();
  const from = new Date(check.lastValues[0].startTime).getTime();

  const url = new URL(alertUrl, window.location.origin);
  url.searchParams.set('from', from.toString());
  url.searchParams.set('to', to.toString());
  url.searchParams.set('isLive', 'false');

  return url.pathname + url.search;
}
