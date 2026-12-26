import { MetricsDataType } from '@hyperdx/common-utils/dist/types';

import type { DeliverySampleWindow } from '@/pipelines/deliveryStatusTypes';
import type { DestinationRuntimeIdentityInput } from '@/pipelines/destinationRuntimeIdentity';
import type { PipelineSignal } from '@/pipelines/destinations';

export type DeliveryMetricTemplate =
  | 'sent-log-records'
  | 'sent-metric-points'
  | 'sent-spans'
  | 'send-failed-log-records'
  | 'send-failed-metric-points'
  | 'send-failed-spans'
  | 'enqueue-failed-log-records'
  | 'enqueue-failed-metric-points'
  | 'enqueue-failed-spans'
  | 'in-flight-log-requests'
  | 'in-flight-metric-requests'
  | 'in-flight-trace-requests'
  | 'queue-size'
  | 'queue-capacity';

type MetricDefinition = Readonly<{
  type: MetricsDataType.Gauge | MetricsDataType.Sum;
  metricName: string;
  dataType: '' | PipelineSignal;
}>;

const definitions: Record<DeliveryMetricTemplate, MetricDefinition> = {
  'sent-log-records': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_sent_log_records',
    dataType: '',
  },
  'sent-metric-points': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_sent_metric_points',
    dataType: '',
  },
  'sent-spans': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_sent_spans',
    dataType: '',
  },
  'send-failed-log-records': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_send_failed_log_records',
    dataType: '',
  },
  'send-failed-metric-points': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_send_failed_metric_points',
    dataType: '',
  },
  'send-failed-spans': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_send_failed_spans',
    dataType: '',
  },
  'enqueue-failed-log-records': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_enqueue_failed_log_records',
    dataType: '',
  },
  'enqueue-failed-metric-points': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_enqueue_failed_metric_points',
    dataType: '',
  },
  'enqueue-failed-spans': {
    type: MetricsDataType.Sum,
    metricName: 'otelcol_exporter_enqueue_failed_spans',
    dataType: '',
  },
  'in-flight-log-requests': {
    type: MetricsDataType.Gauge,
    metricName: 'otelcol_exporter_in_flight_requests',
    dataType: 'logs',
  },
  'in-flight-metric-requests': {
    type: MetricsDataType.Gauge,
    metricName: 'otelcol_exporter_in_flight_requests',
    dataType: 'metrics',
  },
  'in-flight-trace-requests': {
    type: MetricsDataType.Gauge,
    metricName: 'otelcol_exporter_in_flight_requests',
    dataType: 'traces',
  },
  'queue-size': {
    type: MetricsDataType.Gauge,
    metricName: 'otelcol_exporter_queue_size',
    dataType: '',
  },
  'queue-capacity': {
    type: MetricsDataType.Gauge,
    metricName: 'otelcol_exporter_queue_capacity',
    dataType: '',
  },
};
const definitionEntries = new Map(Object.entries(definitions));

export const deliveryMetricDefinition = (template: DeliveryMetricTemplate) => {
  const definition = definitionEntries.get(template);
  if (definition == null) throw new Error('Unknown delivery metric template');
  return definition;
};

const signalTemplates: Record<
  PipelineSignal,
  readonly DeliveryMetricTemplate[]
> = {
  logs: [
    'sent-log-records',
    'send-failed-log-records',
    'enqueue-failed-log-records',
    'in-flight-log-requests',
  ],
  metrics: [
    'sent-metric-points',
    'send-failed-metric-points',
    'enqueue-failed-metric-points',
    'in-flight-metric-requests',
  ],
  traces: [
    'sent-spans',
    'send-failed-spans',
    'enqueue-failed-spans',
    'in-flight-trace-requests',
  ],
};

export const deliveryMetricTemplatesForSignals = (
  signals: readonly PipelineSignal[],
) =>
  [
    ...signals.flatMap(signal => {
      switch (signal) {
        case 'logs':
          return signalTemplates.logs;
        case 'metrics':
          return signalTemplates.metrics;
        case 'traces':
          return signalTemplates.traces;
      }
    }),
    'queue-size',
    'queue-capacity',
  ] satisfies DeliveryMetricTemplate[];

export type DeliveryMetricSnapshotDestination = Readonly<
  Pick<DestinationRuntimeIdentityInput, 'destinationId' | 'destinationKind'> & {
    signals: readonly PipelineSignal[];
  }
>;
export type DeliveryMetricSnapshotPipeline = Readonly<{
  role: DestinationRuntimeIdentityInput['role'];
  pipelineId: string;
  lifecycleLogs?: boolean;
  destinations: readonly DeliveryMetricSnapshotDestination[];
}>;
export type DeliveryMetricSnapshotQuery = Readonly<{
  teamId: string;
  pipelines: readonly DeliveryMetricSnapshotPipeline[];
  window: DeliverySampleWindow;
}>;
export type DeliveryMetricSnapshotRow = Readonly<{
  runtimeId: string;
  collectorInstanceId: string;
  metricName: string;
  dataType: string;
  timestamp: string;
  value: number;
}>;
export type DeliveryMetricSnapshotResult =
  | Readonly<{
      status: 'available';
      rows: readonly DeliveryMetricSnapshotRow[];
    }>
  | Readonly<{
      status: 'unavailable';
      reason: 'missing' | 'query-failed' | 'unavailable';
    }>;
export type DeliveryMetricReader = {
  readSnapshot(
    query: DeliveryMetricSnapshotQuery,
  ): Promise<DeliveryMetricSnapshotResult>;
};
