import type { PipelineResponse } from '@/controllers/pipelines';
import { aggregateDeliveryMetricRows } from '@/pipelines/deliveryMetricAggregation';
import {
  deliveryMetricDefinition,
  type DeliveryMetricReader,
  type DeliveryMetricSnapshotResult,
  type DeliveryMetricTemplate,
  getDeliveryMetricReader,
  MAX_DELIVERY_SNAPSHOT_PIPELINES,
} from '@/pipelines/deliveryMetrics';
import {
  CONTINUOUS_BACKLOG_AGE_BASIS,
  DELIVERY_QUERY_WINDOW_SECONDS,
  DELIVERY_SAMPLE_INTERVAL_SECONDS,
  DELIVERY_STALE_AFTER_SECONDS,
  deriveDestinationDeliveryStatus,
  worstKnownAvailability,
} from '@/pipelines/deliveryStatus';
import type {
  ContinuousBacklogAge,
  DeliveryMetricPoint,
  DeliverySampleWindow,
  DeliverySnapshot,
  DeliveryTelemetrySummary,
  DestinationDeliveryObservation,
  PipelineDeliveryStatus,
} from '@/pipelines/deliveryStatusTypes';
import type { PipelineSignal } from '@/pipelines/destinations';
import { destinationTransports } from '@/pipelines/destinationTransports';
import { mergeDestinationTransportStatuses } from '@/pipelines/destinationTransportStatus';
import { supportsDurableLifecycleDelivery } from '@/pipelines/lifecycleDeliveryPolicy';

const templatesForSignal = (
  signal: PipelineSignal,
): DeliveryMetricTemplate[] => {
  switch (signal) {
    case 'logs':
      return [
        'sent-log-records',
        'send-failed-log-records',
        'enqueue-failed-log-records',
        'in-flight-log-requests',
      ];
    case 'metrics':
      return [
        'sent-metric-points',
        'send-failed-metric-points',
        'enqueue-failed-metric-points',
        'in-flight-metric-requests',
      ];
    case 'traces':
      return [
        'sent-spans',
        'send-failed-spans',
        'enqueue-failed-spans',
        'in-flight-trace-requests',
      ];
  }
};

export const createDeliverySampleWindow = (
  now: Date,
): DeliverySampleWindow => ({
  start: new Date(
    now.getTime() - DELIVERY_QUERY_WINDOW_SECONDS * 1000,
  ).toISOString(),
  end: now.toISOString(),
  sampleIntervalSeconds: DELIVERY_SAMPLE_INTERVAL_SECONDS,
});

const readSnapshot = async (
  teamId: string,
  pipelines: PipelineResponse[],
  window: DeliverySampleWindow,
  reader: DeliveryMetricReader,
): Promise<DeliveryMetricSnapshotResult> => {
  const requested = pipelines
    .map(pipeline => ({
      role: pipeline.target.role,
      pipelineId: pipeline.id,
      lifecycleLogs: supportsDurableLifecycleDelivery(pipeline),
      destinations: pipeline.destinations
        .filter(destination => pipeline.enabled && destination.enabled)
        .map(destination => ({
          destinationId: destination.destinationId,
          destinationKind: destination.kind,
          signals: destination.signals,
        })),
    }))
    .filter(pipeline => pipeline.destinations.length > 0);
  if (requested.length === 0) return { status: 'available', rows: [] };
  if (requested.length > MAX_DELIVERY_SNAPSHOT_PIPELINES) {
    return { status: 'unavailable', reason: 'query-failed' };
  }
  try {
    return await reader.readSnapshot({ teamId, pipelines: requested, window });
  } catch {
    return { status: 'unavailable', reason: 'query-failed' };
  }
};

const snapshotTruth = (
  result: DeliveryMetricSnapshotResult,
): DeliverySnapshot =>
  result.status === 'available'
    ? { status: 'available', provenance: 'advisory' }
    : { ...result, provenance: 'advisory' };

const summarizeTelemetry = (
  destinations: PipelineDeliveryStatus['destinations'],
): DeliveryTelemetrySummary => {
  const enabled = destinations.filter(destination => destination.enabled);
  if (
    enabled.length === 0 ||
    enabled.every(
      destination => destination.telemetry.completeness === 'not-observed',
    )
  ) {
    return { status: 'not-observed', unknown: true };
  }
  const complete = enabled.every(
    destination =>
      destination.telemetry.completeness === 'complete' &&
      destination.telemetry.freshness === 'fresh',
  );
  return complete
    ? { status: 'complete', unknown: false }
    : { status: 'partial', unknown: true };
};

export const summarizeDeliveryTelemetry = (
  delivery: PipelineDeliveryStatus[],
): DeliveryTelemetrySummary => {
  const destinations = delivery.flatMap(pipeline => pipeline.destinations);
  return summarizeTelemetry(destinations);
};

const populateSignalMetrics = (
  metrics: DestinationDeliveryObservation['metrics'],
  signal: PipelineSignal,
  points: Array<DeliveryMetricPoint[] | undefined>,
) => {
  const [sent, failed, dropped, inFlight] = points;
  switch (signal) {
    case 'logs':
      metrics.sent!.logs = sent;
      metrics.sendFailed!.logs = failed;
      metrics.enqueueFailed!.logs = dropped;
      metrics.inFlight!.logs = inFlight;
      break;
    case 'metrics':
      metrics.sent!.metrics = sent;
      metrics.sendFailed!.metrics = failed;
      metrics.enqueueFailed!.metrics = dropped;
      metrics.inFlight!.metrics = inFlight;
      break;
    case 'traces':
      metrics.sent!.traces = sent;
      metrics.sendFailed!.traces = failed;
      metrics.enqueueFailed!.traces = dropped;
      metrics.inFlight!.traces = inFlight;
      break;
  }
};

const derivePipelineStatus = (
  pipeline: PipelineResponse,
  result: DeliveryMetricSnapshotResult,
  bySeries: Map<string, DeliveryMetricPoint[]>,
  window: DeliverySampleWindow,
  now: Date,
): PipelineDeliveryStatus => {
  const destinations = pipeline.destinations.map(destination => {
    const enabled = pipeline.enabled && destination.enabled;
    const statuses = destinationTransports(
      {
        role: pipeline.target.role,
        pipelineId: pipeline.id,
        destinationId: destination.destinationId,
        destinationKind: destination.kind,
      },
      destination.signals,
      supportsDurableLifecycleDelivery(pipeline),
    ).map(transport => {
      const runtimeId = transport.runtimeId;
      const pointsFor = (template: DeliveryMetricTemplate) => {
        const definition = deliveryMetricDefinition(template);
        return bySeries.get(
          `${runtimeId}\0${definition.metricName}\0${definition.dataType}`,
        );
      };
      const metrics: DestinationDeliveryObservation['metrics'] = {
        sent: {},
        sendFailed: {},
        enqueueFailed: {},
        inFlight: {},
        queueSize: enabled ? pointsFor('queue-size') : undefined,
        queueCapacity: enabled ? pointsFor('queue-capacity') : undefined,
      };
      transport.metricSignals.forEach(signal =>
        populateSignalMetrics(
          metrics,
          signal,
          templatesForSignal(signal).map(template =>
            enabled ? pointsFor(template) : undefined,
          ),
        ),
      );
      return deriveDestinationDeliveryStatus({
        enabled,
        signals: transport.metricSignals,
        metrics,
        window,
        now: now.toISOString(),
        staleAfterSeconds: DELIVERY_STALE_AFTER_SECONDS,
      });
    });
    return {
      destinationId: destination.destinationId,
      name: destination.name,
      kind: destination.kind,
      enabled,
      ...mergeDestinationTransportStatuses(statuses),
      ...(destination.kind === 'lake-firehose'
        ? { measurementUnit: 'archive-records' as const }
        : {}),
    };
  });
  return {
    pipelineId: pipeline.id,
    worstKnownAvailability: worstKnownAvailability(
      destinations.map(destination => destination.effectiveStatus),
    ),
    telemetry: {
      ...summarizeTelemetry(destinations),
      snapshot: snapshotTruth(result),
    },
    destinations,
  };
};

export const readPipelineDeliveryStatuses = async (
  teamId: string,
  pipelines: PipelineResponse[],
  now = new Date(),
  reader: DeliveryMetricReader = getDeliveryMetricReader(),
): Promise<PipelineDeliveryStatus[]> => {
  const window = createDeliverySampleWindow(now);
  const result = await readSnapshot(teamId, pipelines, window, reader);
  const bySeries =
    result.status === 'available'
      ? aggregateDeliveryMetricRows(result.rows)
      : new Map<string, DeliveryMetricPoint[]>();
  return pipelines.map(pipeline =>
    derivePipelineStatus(pipeline, result, bySeries, window, now),
  );
};

export const readPipelineDeliveryStatus = async (
  teamId: string,
  pipeline: PipelineResponse,
  now = new Date(),
  reader: DeliveryMetricReader = getDeliveryMetricReader(),
): Promise<PipelineDeliveryStatus> =>
  (await readPipelineDeliveryStatuses(teamId, [pipeline], now, reader))[0];

export const worstContinuousBacklogAge = (
  delivery: PipelineDeliveryStatus[],
  window: DeliverySampleWindow,
): ContinuousBacklogAge => {
  const ages = delivery.flatMap(pipeline =>
    pipeline.destinations
      .filter(destination => destination.enabled)
      .map(destination => destination.continuousBacklogAge),
  );
  if (ages.length === 0) {
    return {
      basis: CONTINUOUS_BACKLOG_AGE_BASIS,
      status: 'unknown',
      ageSeconds: null,
      lowerBound: false,
      observedAt: null,
      window,
      precisionSeconds: window.sampleIntervalSeconds,
      reason: 'no-enabled-destinations',
    };
  }
  const measured = ages.filter(age => age.ageSeconds != null);
  if (measured.length > 0) {
    return measured.reduce((worst, age) =>
      age.ageSeconds! > worst.ageSeconds! ? age : worst,
    );
  }
  return ages.find(age => age.status === 'stale') ?? ages[0];
};
