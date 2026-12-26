import { readAlertBudget } from '@/tasks/checkAlerts/searchBudget';

/** More windows than this in one piece would make its findings hard to read. */
const MAX_PIECE_WINDOWS = 500;
/** Without figures from ClickHouse, grow only this far. */
const MAX_BLIND_WINDOWS = 16;

/** How much of its limit a search read, from the answer of ClickHouse. */
export function shareOfLimit(answer: unknown): number | undefined {
  const { statistics } = (answer ?? {}) as {
    statistics?: { rows_read?: number; bytes_read?: number };
  };
  if (!statistics) return;
  const { rows, bytes } = readAlertBudget();
  const share = Math.max(
    Number(statistics.rows_read) / rows,
    Number(statistics.bytes_read) / bytes,
  );
  return Number.isFinite(share) ? share : undefined;
}

/**
 * The size of the next piece, so that it should read about half of what a
 * search may. How much one window costs differs a lot: some queries read the
 * same for a minute and for an hour. So follow what the last piece really read
 * instead of its length.
 */
export function nextPieceWindows(windows: number, share: number | undefined) {
  if (share === undefined)
    return windows < MAX_BLIND_WINDOWS ? windows * 2 : windows;
  if (share < 0.25) return Math.min(windows * 2, MAX_PIECE_WINDOWS);
  // Not smaller above that: the piece did fit, and some queries read as much for
  // a shorter time. Only a search that passes the limit halves the next one.
  return windows;
}
