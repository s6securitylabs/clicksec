import type { DestinationDeliveryStatus } from '@/pipelines/deliveryStatusTypes';

/** Encoded archive transports expose aggregate record counters, never invented per-signal counts. */
export function mergeTransportSignalCounters(
  statuses: DestinationDeliveryStatus[],
) {
  return Object.fromEntries(
    (['logs', 'traces', 'metrics'] as const).flatMap(signal => {
      const observations = statuses.flatMap(status => {
        const observation =
          signal === 'logs'
            ? status.signals.logs
            : signal === 'traces'
              ? status.signals.traces
              : status.signals.metrics;
        return observation == null ? [] : [observation];
      });
      if (observations.length === 0) return [];
      const sum = (values: Array<number | null>) =>
        values.every(value => value != null)
          ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
          : null;
      const evidence = observations.map(item => item.failureEvidence);
      return [
        [
          signal,
          {
            sent: sum(observations.map(item => item.sent)),
            throughputPerSecond: sum(
              observations.map(item => item.throughputPerSecond),
            ),
            failureEvidence: {
              retry: {
                status: evidence.some(item => item.retry.status === 'retrying')
                  ? ('retrying' as const)
                  : evidence.every(item => item.retry.status === 'idle')
                    ? ('idle' as const)
                    : ('not-observed' as const),
                inFlightRequests: sum(
                  evidence.map(item => item.retry.inFlightRequests),
                ),
              },
              terminal: {
                status: evidence.some(
                  item => item.terminal.status === 'observed',
                )
                  ? ('observed' as const)
                  : evidence.every(item => item.terminal.status === 'clear')
                    ? ('clear' as const)
                    : ('not-observed' as const),
                failed: sum(evidence.map(item => item.terminal.failed)),
              },
              overflow: {
                status: evidence.some(
                  item => item.overflow.status === 'proven-drop',
                )
                  ? ('proven-drop' as const)
                  : evidence.every(item => item.overflow.status === 'clear')
                    ? ('clear' as const)
                    : ('not-observed' as const),
                dropped: sum(evidence.map(item => item.overflow.dropped)),
                payloadRecoverable: false as const,
                genericPayloadDlq: false as const,
              },
            },
          },
        ],
      ];
    }),
  );
}
