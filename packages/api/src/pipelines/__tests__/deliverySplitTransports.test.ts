import { MetricsDataType } from '@hyperdx/common-utils/dist/types';

import {
  buildDeliveryMetricSnapshotQuery,
  parseDeliveryMetricSnapshotRows,
} from '@/pipelines/deliveryMetricSnapshot';
import { deriveDestinationDeliveryStatus } from '@/pipelines/deliveryStatus';
import { mergeDestinationTransportStatuses } from '@/pipelines/destinationTransportStatus';

const window = {
  start: '2026-10-06T12:00:00Z',
  end: '2026-10-06T12:00:15Z',
  sampleIntervalSeconds: 15,
};
const points = (value: number) => [
  { timestamp: window.start, value },
  { timestamp: window.end, value },
];
const status = (size: number | undefined) =>
  deriveDestinationDeliveryStatus({
    enabled: true,
    signals: ['logs'],
    window,
    now: window.end,
    staleAfterSeconds: 30,
    metrics: {
      sent: { logs: points(10) },
      sendFailed: { logs: points(0) },
      enqueueFailed: { logs: points(0) },
      inFlight: { logs: points(0) },
      queueSize: size == null ? undefined : points(size),
      queueCapacity: points(100),
    },
  });
describe('physical destination delivery observations', () => {
  it('queries both exact transports with separate queue series for a mixed lifecycle destination', () => {
    const result = buildDeliveryMetricSnapshotQuery(
      {
        teamId: 'team',
        window,
        pipelines: [
          {
            pipelineId: 'pipeline',
            role: 'gateway',
            lifecycleLogs: true,
            destinations: [
              {
                destinationId: '70000000-0000-4000-8000-000000000011',
                destinationKind: 'clickhouse',
                signals: ['logs', 'metrics', 'traces'],
              },
            ],
          },
        ],
      },
      {
        database: 'default',
        tables: {
          [MetricsDataType.Gauge]: 'otel_metrics_gauge',
          [MetricsDataType.Sum]: 'otel_metrics_sum',
        },
      },
    );
    expect(result.query_params.runtimeId0).toBe(
      'clickhouse/gateway-pipeline-70000000-0000-4000-8000-000000000011',
    );
    expect(result.query_params.runtimeId1).toBe(
      `${result.query_params.runtimeId0}-nonlogs`,
    );
    expect(result.query_params.dataTypes0).toEqual(['logs']);
    expect(result.query_params.dataTypes1).toEqual(['metrics', 'traces']);
  });
  it('does not hide one saturated queue behind an empty sibling queue', () => {
    const result = mergeDestinationTransportStatuses([status(100), status(0)]);
    expect(result.queue.pressure).toBe(1);
    expect(result.availability).not.toBe('healthy');
  });
  it('reads encoded native archive counters as physical log records without dropping non-log queues', () => {
    const input = {
      teamId: 'team',
      window,
      pipelines: [
        {
          pipelineId: 'pipeline',
          role: 'gateway' as const,
          lifecycleLogs: true,
          destinations: [
            {
              destinationId: '70000000-0000-4000-8000-000000000011',
              destinationKind: 'lake-firehose' as const,
              signals: ['logs', 'metrics', 'traces'] as const,
            },
          ],
        },
      ],
    };
    const query = buildDeliveryMetricSnapshotQuery(input, {
      database: 'default',
      tables: {
        [MetricsDataType.Gauge]: 'gauge',
        [MetricsDataType.Sum]: 'sum',
      },
    });
    expect(query.query_params.dataTypes1).toEqual(['logs']);
    expect(query.query_params.metricNames1).toContain(
      'otelcol_exporter_sent_log_records',
    );
    expect(query.query_params.metricNames1).not.toContain(
      'otelcol_exporter_sent_metric_points',
    );
    expect(
      parseDeliveryMetricSnapshotRows(
        [
          {
            runtimeId: query.query_params.runtimeId1,
            collectorInstanceId: 'owned',
            metricName: 'otelcol_exporter_sent_log_records',
            dataType: '',
            timestampMs: Date.parse(window.end),
            value: 12,
          },
        ],
        input,
      ).status,
    ).toBe('available');
  });
  it('sums shared encoded record counts across physical transports and preserves missing counts', () => {
    const one = status(0);
    expect(
      mergeDestinationTransportStatuses([one, one]).signals.logs?.sent,
    ).toBe(0);
    const active = structuredClone(one);
    active.signals.logs!.sent = 9;
    active.signals.logs!.throughputPerSecond = 3;
    expect(
      mergeDestinationTransportStatuses([active, active]).signals.logs,
    ).toMatchObject({ sent: 18, throughputPerSecond: 6 });
    active.signals.logs!.sent = null;
    expect(
      mergeDestinationTransportStatuses([active, one]).signals.logs?.sent,
    ).toBeNull();
  });
  it('does not claim complete or healthy delivery when one physical queue is missing', () => {
    const result = mergeDestinationTransportStatuses([
      status(0),
      status(undefined),
    ]);
    expect(result.telemetry.completeness).not.toBe('complete');
    expect(result.availability).not.toBe('healthy');
    expect(result.queue.size).toBeNull();
  });
});
