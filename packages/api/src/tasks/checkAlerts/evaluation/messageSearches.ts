/**
 * All searches for the messages of one check together may take this long. It
 * must stay well below the time a check holds its claim (DETECTION_LEASE_MS),
 * or a slow ClickHouse would cost the result and every message, check after
 * check.
 */
export const MESSAGE_SEARCHES_MS = 60_000;

/** Runs a search, and gives up when the time of all searches is over. */
export type LimitSearch = <T>(
  search: (signal: AbortSignal) => Promise<T>,
) => Promise<T>;

/** The time starts now. */
export const limitMessageSearches = (): LimitSearch => {
  const signal = AbortSignal.timeout(MESSAGE_SEARCHES_MS);
  const over = new Promise<never>((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    }),
  );
  over.catch(() => undefined);
  return async search => {
    signal.throwIfAborted();
    // Not every search can be stopped, so do not wait for it to stop.
    return Promise.race([search(signal), over]);
  };
};
