import { aggregateDeliveryMetricRows } from '@/pipelines/deliveryMetricAggregation';
import type { DeliveryMetricSnapshotRow } from '@/pipelines/deliveryMetrics';

const RUNTIME_ID = 'otlp_http/edge-pipeline-a-destination-a';
const T0 = '2026-08-31T12:04:00.000Z';
const T1 = '2026-08-31T12:04:15.000Z';

const row = (
  collectorInstanceId: string,
  metricName: string,
  timestamp: string,
  value: number,
  dataType = '',
): DeliveryMetricSnapshotRow => ({
  runtimeId: RUNTIME_ID,
  collectorInstanceId,
  metricName,
  dataType,
  timestamp,
  value,
});

describe('Collector instance delivery metric aggregation', () => {
  it('turns independent cumulative counters into summed non-negative deltas', () => {
    const result = aggregateDeliveryMetricRows([
      row('collector-a', 'otelcol_exporter_sent_log_records', T0, 100),
      row('collector-a', 'otelcol_exporter_sent_log_records', T1, 4),
      row('collector-b', 'otelcol_exporter_sent_log_records', T0, 1_000),
      row('collector-c', 'otelcol_exporter_sent_log_records', T1, 5_000),
    ]);

    expect(
      result.get(`${RUNTIME_ID}\0otelcol_exporter_sent_log_records\0`),
    ).toEqual([
      { timestamp: T0, value: 0 },
      { timestamp: T1, value: 4 },
    ]);
  });

  it.each([
    ['otelcol_exporter_queue_size', '', 6, 10],
    ['otelcol_exporter_queue_capacity', '', 30, 40],
    ['otelcol_exporter_in_flight_requests', 'logs', 4, 7],
  ])(
    'sums active %s gauges independently in every bucket',
    (metricName, dataType, expectedT0, expectedT1) => {
      const result = aggregateDeliveryMetricRows([
        row('collector-a', metricName, T0, expectedT0 - 4, dataType),
        row('collector-a', metricName, T1, expectedT1 - 6, dataType),
        row('collector-b', metricName, T0, 4, dataType),
        row('collector-c', metricName, T1, 6, dataType),
      ]);

      expect(result.get(`${RUNTIME_ID}\0${metricName}\0${dataType}`)).toEqual([
        { timestamp: T0, value: expectedT0 },
        { timestamp: T1, value: expectedT1 },
      ]);
    },
  );
});
