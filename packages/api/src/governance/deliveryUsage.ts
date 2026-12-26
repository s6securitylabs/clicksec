import { listPipelines } from '@/controllers/pipelines';
import {
  counterVolume,
  estimateDeliveryCost,
} from '@/governance/usageAccounting';
import {
  deliveryMetricDefinition,
  getDeliveryMetricReader,
} from '@/pipelines/deliveryMetrics';
import { destinationRuntimeIdentity } from '@/pipelines/destinationRuntimeIdentity';
import type { PipelineSignal } from '@/pipelines/destinations';

export function sentUsageMetric(kind: string, signal: PipelineSignal) {
  // Raw archive envelopes are counted by the physical exporter as log records;
  // that aggregate cannot establish the original per-signal denominator.
  if (kind === 'lake-firehose') return null;
  switch (signal) {
    case 'logs':
      return deliveryMetricDefinition('sent-log-records').metricName;
    case 'traces':
      return deliveryMetricDefinition('sent-spans').metricName;
    case 'metrics':
      return deliveryMetricDefinition('sent-metric-points').metricName;
  }
}

/** Advisory exporter acknowledgements, including retries. A counter reset,
 * incomplete instance series or invalid sample leaves the volume unknown.
 */
export async function readDestinationUsage(
  teamId: string,
  price?: string,
  now = new Date(),
) {
  const pipelines = await listPipelines(teamId);
  if (pipelines.length > 16)
    throw new Error('Destination usage exceeds its bounded pipeline inventory');
  const endMs = Math.floor(now.getTime() / 15_000) * 15_000;
  const window = {
    start: new Date(endMs - 5 * 60_000).toISOString(),
    end: new Date(endMs).toISOString(),
  };
  const requested = pipelines
    .map(pipeline => ({
      role: pipeline.target.role,
      pipelineId: pipeline.id,
      destinations: pipeline.destinations
        .filter(
          destination =>
            pipeline.enabled &&
            destination.enabled &&
            destination.signals.some(
              signal => sentUsageMetric(destination.kind, signal) != null,
            ),
        )
        .map(destination => ({
          destinationId: destination.destinationId,
          destinationKind: destination.kind,
          signals: destination.signals,
        })),
    }))
    .filter(pipeline => pipeline.destinations.length > 0);
  const snapshot =
    requested.length === 0
      ? { status: 'available' as const, rows: [] }
      : await getDeliveryMetricReader().readSnapshot({
          teamId,
          pipelines: requested,
          window: { ...window, sampleIntervalSeconds: 15 },
        });
  const destinations = pipelines.flatMap(pipeline =>
    pipeline.destinations.flatMap(destination => {
      const runtimeId = destinationRuntimeIdentity({
        role: pipeline.target.role,
        pipelineId: pipeline.id,
        destinationId: destination.destinationId,
        destinationKind: destination.kind,
      }).runtimeId;
      return destination.signals.map(signal => {
        const metric = sentUsageMetric(destination.kind, signal);
        const volume =
          !pipeline.enabled || !destination.enabled
            ? { status: 'unavailable' as const, reason: 'disabled' as const }
            : counterVolume(
                metric == null
                  ? []
                  : snapshot.status === 'available'
                    ? snapshot.rows
                        .filter(
                          row =>
                            row.runtimeId === runtimeId &&
                            row.metricName === metric,
                        )
                        .map(row => ({
                          instanceId: row.collectorInstanceId,
                          timestamp: row.timestamp,
                          value: row.value,
                        }))
                    : [],
                window.start,
                window.end,
              );
        return {
          pipelineId: pipeline.id,
          pipelineName: pipeline.name,
          destinationId: destination.destinationId,
          destinationKind: destination.kind,
          signal,
          volume,
          estimate:
            volume.status === 'available'
              ? estimateDeliveryCost(volume.units, price)
              : null,
        };
      });
    }),
  );
  return { observedAt: new Date().toISOString(), window, destinations };
}
