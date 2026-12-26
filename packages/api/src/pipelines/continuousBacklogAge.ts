import type {
  ContinuousBacklogAge,
  DeliveryMetricPoint,
  DestinationDeliveryObservation,
} from '@/pipelines/deliveryStatusTypes';

export const CONTINUOUS_BACKLOG_AGE_BASIS =
  'sampled-continuously-positive-queue-run' as const;

export const orderedDeliveryMetricPoints = (
  points: DeliveryMetricPoint[] | undefined,
) =>
  points
    ?.filter(
      point =>
        Number.isFinite(point.value) &&
        Number.isFinite(Date.parse(point.timestamp)),
    )
    .sort(
      (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
    );

export const unknownContinuousBacklogAge = (
  window: DestinationDeliveryObservation['window'],
  reason: NonNullable<ContinuousBacklogAge['reason']>,
  observedAt: string | null = null,
): ContinuousBacklogAge => ({
  basis: CONTINUOUS_BACKLOG_AGE_BASIS,
  status: 'unknown',
  ageSeconds: null,
  lowerBound: false,
  observedAt,
  window,
  precisionSeconds: window.sampleIntervalSeconds,
  reason,
});

export const deriveContinuousBacklogAge = ({
  queueSize,
  window,
  now,
  staleAfterSeconds,
}: Pick<
  DestinationDeliveryObservation,
  'window' | 'now' | 'staleAfterSeconds'
> & {
  queueSize: DeliveryMetricPoint[] | undefined;
}): ContinuousBacklogAge => {
  const samples = orderedDeliveryMetricPoints(queueSize);
  if (samples == null || samples.length === 0) {
    return unknownContinuousBacklogAge(window, 'missing-series');
  }
  const latest = samples.at(-1)!;
  const latestMs = Date.parse(latest.timestamp);
  const observedAt = new Date(latestMs).toISOString();
  if (Date.parse(now) - latestMs > staleAfterSeconds * 1000) {
    return {
      ...unknownContinuousBacklogAge(window, 'invalid-series', observedAt),
      status: 'stale',
      reason: undefined,
    };
  }
  if (latest.value <= 0) {
    return {
      basis: CONTINUOUS_BACKLOG_AGE_BASIS,
      status: 'clear',
      ageSeconds: 0,
      lowerBound: false,
      observedAt,
      window,
      precisionSeconds: window.sampleIntervalSeconds,
    };
  }
  const maximumGapMs = window.sampleIntervalSeconds * 1500;
  let firstPositiveIndex = samples.length - 1;
  while (
    firstPositiveIndex > 0 &&
    samples.at(firstPositiveIndex - 1)!.value > 0
  ) {
    const current = samples.at(firstPositiveIndex)!;
    const previous = samples.at(firstPositiveIndex - 1)!;
    if (
      Date.parse(current.timestamp) - Date.parse(previous.timestamp) >
      maximumGapMs
    ) {
      return unknownContinuousBacklogAge(window, 'sample-gap', observedAt);
    }
    firstPositiveIndex -= 1;
  }
  const firstPositiveMs = Date.parse(samples.at(firstPositiveIndex)!.timestamp);
  if (firstPositiveIndex === 0) {
    if (firstPositiveMs - Date.parse(window.start) > maximumGapMs) {
      return unknownContinuousBacklogAge(window, 'sample-gap', observedAt);
    }
    return {
      basis: CONTINUOUS_BACKLOG_AGE_BASIS,
      status: 'lower-bound',
      ageSeconds: (latestMs - firstPositiveMs) / 1000,
      lowerBound: true,
      observedAt,
      window,
      precisionSeconds: window.sampleIntervalSeconds,
    };
  }
  return {
    basis: CONTINUOUS_BACKLOG_AGE_BASIS,
    status: 'measured',
    ageSeconds: (latestMs - firstPositiveMs) / 1000,
    lowerBound: false,
    observedAt,
    window,
    precisionSeconds: window.sampleIntervalSeconds,
  };
};
