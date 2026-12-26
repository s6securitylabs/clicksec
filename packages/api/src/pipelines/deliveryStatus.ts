import {
  deriveContinuousBacklogAge,
  orderedDeliveryMetricPoints as ordered,
  unknownContinuousBacklogAge,
} from '@/pipelines/continuousBacklogAge';
import type {
  DeliveryAvailability,
  DeliveryMetricPoint,
  DestinationDeliveryObservation,
  DestinationDeliveryStatus,
  SignalMetrics,
} from '@/pipelines/deliveryStatusTypes';
import type { PipelineSignal } from '@/pipelines/destinations';

export {
  CONTINUOUS_BACKLOG_AGE_BASIS,
  deriveContinuousBacklogAge,
} from '@/pipelines/continuousBacklogAge';
export type {
  ContinuousBacklogAge,
  DeliveryAvailability,
  DeliveryMetricPoint,
  DeliverySampleWindow,
  DestinationDeliveryObservation,
  DestinationDeliveryStatus,
  PipelineDeliveryStatus,
} from '@/pipelines/deliveryStatusTypes';

export const DELIVERY_SAMPLE_INTERVAL_SECONDS = 15;
export const DELIVERY_QUERY_WINDOW_SECONDS = 5 * 60;
export const DELIVERY_STALE_AFTER_SECONDS = 30;
const counterStats = (points: DeliveryMetricPoint[] | undefined) => {
  const samples = ordered(points);
  if (samples == null || samples.length < 2) return null;
  const [first, ...remaining] = samples;
  let previous = first;
  let increase = 0;
  for (const sample of remaining) {
    const difference = sample.value - previous.value;
    increase += difference >= 0 ? difference : sample.value;
    previous = sample;
  }
  const durationSeconds =
    (Date.parse(samples.at(-1)!.timestamp) - Date.parse(first.timestamp)) /
    1000;
  if (durationSeconds <= 0) return null;
  return { increase, throughput: increase / durationSeconds };
};

const latestGauge = (points: DeliveryMetricPoint[] | undefined) =>
  ordered(points)?.at(-1)?.value ?? null;

const seriesFor = (
  metrics: SignalMetrics | undefined,
  signal: PipelineSignal,
) => {
  switch (signal) {
    case 'logs':
      return metrics?.logs;
    case 'metrics':
      return metrics?.metrics;
    case 'traces':
      return metrics?.traces;
  }
};

export const deriveDestinationDeliveryStatus = (
  observation: DestinationDeliveryObservation,
): DestinationDeliveryStatus => {
  const observedTimes: number[] = [];
  const requiredTimes: number[] = [];
  let complete = true;
  let requiredComplete = true;
  const signalResults = Object.fromEntries(
    observation.signals.map(signal => {
      const sentPoints = seriesFor(observation.metrics.sent, signal);
      const failedPoints = seriesFor(observation.metrics.sendFailed, signal);
      const droppedPoints = seriesFor(
        observation.metrics.enqueueFailed,
        signal,
      );
      const inFlightPoints = seriesFor(observation.metrics.inFlight, signal);
      const sent = counterStats(sentPoints);
      const failed = counterStats(failedPoints);
      const dropped = counterStats(droppedPoints);
      const inFlight = latestGauge(inFlightPoints);
      requiredComplete &&= sent != null;
      complete &&=
        sent != null && failed != null && dropped != null && inFlight != null;
      for (const [points, required] of [
        [sentPoints, true],
        [failedPoints, false],
        [droppedPoints, false],
        [inFlightPoints, false],
      ] as const) {
        const latest = ordered(points)?.at(-1);
        if (latest != null) {
          const timestamp = Date.parse(latest.timestamp);
          observedTimes.push(timestamp);
          if (required) requiredTimes.push(timestamp);
        }
      }
      return [
        signal,
        {
          sent: sent?.increase ?? null,
          throughputPerSecond: sent?.throughput ?? null,
          failureEvidence: {
            retry: {
              status:
                inFlight == null
                  ? ('not-observed' as const)
                  : inFlight > 0
                    ? ('retrying' as const)
                    : ('idle' as const),
              inFlightRequests: inFlight,
            },
            terminal: {
              status:
                failed == null
                  ? ('not-observed' as const)
                  : failed.increase > 0
                    ? ('observed' as const)
                    : ('clear' as const),
              failed: failed?.increase ?? null,
            },
            overflow: {
              status:
                dropped == null
                  ? ('not-observed' as const)
                  : dropped.increase > 0
                    ? ('proven-drop' as const)
                    : ('clear' as const),
              dropped: dropped?.increase ?? null,
              payloadRecoverable: false as const,
              genericPayloadDlq: false as const,
            },
          },
        },
      ];
    }),
  );

  const sizePoint = ordered(observation.metrics.queueSize)?.at(-1);
  const capacityPoint = ordered(observation.metrics.queueCapacity)?.at(-1);
  for (const point of [sizePoint, capacityPoint]) {
    if (point != null) {
      const timestamp = Date.parse(point.timestamp);
      observedTimes.push(timestamp);
      requiredTimes.push(timestamp);
    }
  }
  const size = sizePoint?.value ?? null;
  const capacity = capacityPoint?.value ?? null;
  requiredComplete &&= size != null && capacity != null && capacity > 0;
  complete &&= size != null && capacity != null && capacity > 0;
  const observedMs =
    observedTimes.length === 0 ? null : Math.min(...observedTimes);
  const requiredObservedMs =
    requiredTimes.length === 0 ? null : Math.min(...requiredTimes);
  const observedStale =
    observedMs != null &&
    Date.parse(observation.now) - observedMs >
      observation.staleAfterSeconds * 1000;
  const requiredStale =
    requiredObservedMs != null &&
    Date.parse(observation.now) - requiredObservedMs >
      observation.staleAfterSeconds * 1000;
  const pressure =
    size != null && capacity != null && capacity > 0 ? size / capacity : null;
  const availability: DeliveryAvailability = !observation.enabled
    ? 'disabled'
    : !requiredComplete
      ? 'unknown'
      : requiredStale
        ? 'stale'
        : (pressure ?? 0) >= 0.9
          ? 'failing'
          : (size ?? 0) > 0
            ? 'degraded'
            : 'healthy';
  const hasFailure = Object.values(signalResults).some(
    signal =>
      signal.failureEvidence.terminal.status === 'observed' ||
      signal.failureEvidence.overflow.status === 'proven-drop',
  );

  return {
    availability,
    effectiveStatus:
      observation.enabled && hasFailure ? 'failing' : availability,
    signals: signalResults,
    queue: { size, capacity, pressure },
    telemetry: {
      completeness: !observation.enabled
        ? 'not-observed'
        : complete
          ? 'complete'
          : observedMs == null
            ? 'not-observed'
            : 'partial',
      freshness:
        observedMs == null ? 'unknown' : observedStale ? 'stale' : 'fresh',
      observedAt:
        observedMs == null ? null : new Date(observedMs).toISOString(),
    },
    continuousBacklogAge: observation.enabled
      ? deriveContinuousBacklogAge({
          queueSize: observation.metrics.queueSize,
          window: observation.window,
          now: observation.now,
          staleAfterSeconds: observation.staleAfterSeconds,
        })
      : unknownContinuousBacklogAge(observation.window, 'disabled'),
  };
};

const availabilityRank = (
  status: Exclude<DeliveryAvailability, 'disabled'>,
) => {
  switch (status) {
    case 'healthy':
      return 0;
    case 'degraded':
      return 1;
    case 'stale':
      return 2;
    case 'unknown':
      return 3;
    case 'failing':
      return 4;
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
};

export const worstKnownAvailability = (
  statuses: DeliveryAvailability[],
): Exclude<DeliveryAvailability, 'disabled'> => {
  const enabled = statuses.filter(
    (status): status is Exclude<DeliveryAvailability, 'disabled'> =>
      status !== 'disabled',
  );
  if (enabled.length === 0) return 'unknown';
  return enabled.reduce((worst, status) =>
    availabilityRank(status) > availabilityRank(worst) ? status : worst,
  );
};
