/** After a failed import, retry sooner than the normal interval so a transient
 * MISP or ClickHouse fault does not leave indicators stale for a whole cycle.
 */
export const THREAT_INTEL_FAILURE_RETRY_MS = 5 * 60 * 1000;

export function nextThreatIntelRun(
  finishedAt: number,
  intervalMs: number,
  succeeded: boolean,
) {
  return (
    finishedAt +
    (succeeded
      ? intervalMs
      : Math.min(intervalMs, THREAT_INTEL_FAILURE_RETRY_MS))
  );
}
