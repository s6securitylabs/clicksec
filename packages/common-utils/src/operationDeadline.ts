/** Invoke at mutation issue time, never at module load or React render time. */
export function operationDeadlineIso(durationMs: number): string {
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs < 1 ||
    durationMs > 86400000
  )
    throw new Error(
      'Operation deadline duration must be between one millisecond and one day',
    );
  return new Date(Date.now() + durationMs).toISOString();
}
