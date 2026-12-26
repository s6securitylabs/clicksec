/**
 * Shown while a chart has neither an answer nor an error. A query can sit in
 * that state without loading: it has not been allowed to start, it was
 * cancelled, or its retry is on hold while the tab is in the background. None
 * of those is an answer, so none may look like "N/A", "No data" or an empty
 * table.
 */
export default function ChartWaitingState({
  isLoading,
}: {
  isLoading: boolean;
}) {
  return (
    <div
      data-testid="chart-waiting-state"
      className="d-flex h-100 w-100 align-items-center justify-content-center text-muted"
    >
      {isLoading ? 'Loading Chart Data...' : 'Waiting to load data...'}
    </div>
  );
}
