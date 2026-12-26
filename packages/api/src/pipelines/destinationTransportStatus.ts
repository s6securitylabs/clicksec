import { worstKnownAvailability } from '@/pipelines/deliveryStatus';
import type { DestinationDeliveryStatus } from '@/pipelines/deliveryStatusTypes';
import { mergeTransportSignalCounters } from '@/pipelines/transportSignalCounters';

/** Every intended physical queue must be observed before delivery is complete. */
export function mergeDestinationTransportStatuses(
  statuses: DestinationDeliveryStatus[],
): DestinationDeliveryStatus {
  const first = statuses.at(0);
  if (first == null)
    throw new Error('Destination transport observations are empty');
  if (statuses.length === 1) return first;
  const allDisabled = statuses.every(
    status => status.availability === 'disabled',
  );
  const sum = (value: (status: DestinationDeliveryStatus) => number | null) =>
    statuses.every(status => value(status) != null)
      ? statuses.reduce((total, status) => total + (value(status) ?? 0), 0)
      : null;
  const pressures = statuses.flatMap(status =>
    status.queue.pressure == null ? [] : [status.queue.pressure],
  );
  const ages = statuses.map(status => status.continuousBacklogAge);
  const measured = ages.filter(age => age.ageSeconds != null);
  const age =
    measured.length === 0
      ? (ages.find(age => age.status === 'stale') ?? first.continuousBacklogAge)
      : measured.reduce((worst, current) =>
          (current.ageSeconds ?? 0) > (worst.ageSeconds ?? 0) ? current : worst,
        );
  const times = statuses
    .flatMap(status =>
      status.telemetry.observedAt == null ? [] : [status.telemetry.observedAt],
    )
    .sort();
  return {
    availability: allDisabled
      ? 'disabled'
      : worstKnownAvailability(statuses.map(status => status.availability)),
    effectiveStatus: allDisabled
      ? 'disabled'
      : worstKnownAvailability(statuses.map(status => status.effectiveStatus)),
    signals: mergeTransportSignalCounters(statuses),
    queue: {
      size: sum(status => status.queue.size),
      capacity: sum(status => status.queue.capacity),
      pressure:
        pressures.length === statuses.length ? Math.max(...pressures) : null,
    },
    telemetry: {
      completeness: statuses.every(
        status => status.telemetry.completeness === 'complete',
      )
        ? 'complete'
        : statuses.every(
              status => status.telemetry.completeness === 'not-observed',
            )
          ? 'not-observed'
          : 'partial',
      freshness: statuses.every(
        status => status.telemetry.freshness === 'fresh',
      )
        ? 'fresh'
        : statuses.some(status => status.telemetry.freshness === 'stale')
          ? 'stale'
          : 'unknown',
      observedAt: times.at(-1) ?? null,
    },
    continuousBacklogAge: age,
  };
}
