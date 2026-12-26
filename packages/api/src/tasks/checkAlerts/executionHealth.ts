import type { IDetectionExecution } from '@/models/detectionExecution';

/** Bounded recent execution evidence, independent of the last good alert state.
 * Older installations can have released evaluating rows; those are unknown,
 * never silently counted as successful or repaired by this read. */
export function summarizeExecutionHealth(
  newestFirst: Pick<
    IDetectionExecution,
    'status' | 'windowStart' | 'finishedAt'
  >[],
  limit: number,
) {
  const latest = newestFirst[0];
  const failures: typeof newestFirst = [];
  for (const run of newestFirst) {
    if (run.status !== 'failed') break;
    failures.push(run);
  }
  return {
    status: !latest
      ? 'unknown'
      : latest.status === 'failed'
        ? 'failing'
        : latest.status === 'needs_reconciliation'
          ? 'needs_reconciliation'
          : latest.status === 'completed'
            ? 'healthy'
            : 'unknown',
    consecutiveFailures: failures.length,
    failureCountIsLowerBound: failures.length === limit,
    firstFailedWindow: failures.at(-1)?.windowStart ?? null,
    lastSuccessfulWindow:
      newestFirst.find(run => run.status === 'completed')?.windowStart ?? null,
    sampledExecutions: newestFirst.length,
  };
}
