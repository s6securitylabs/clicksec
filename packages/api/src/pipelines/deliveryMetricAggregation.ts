import type { DeliveryMetricSnapshotRow } from '@/pipelines/deliveryMetricDefinitions';
import type { DeliveryMetricPoint } from '@/pipelines/deliveryStatusTypes';

const CUMULATIVE_METRIC_NAMES = new Set([
  'otelcol_exporter_sent_log_records',
  'otelcol_exporter_sent_metric_points',
  'otelcol_exporter_sent_spans',
  'otelcol_exporter_send_failed_log_records',
  'otelcol_exporter_send_failed_metric_points',
  'otelcol_exporter_send_failed_spans',
  'otelcol_exporter_enqueue_failed_log_records',
  'otelcol_exporter_enqueue_failed_metric_points',
  'otelcol_exporter_enqueue_failed_spans',
]);

const ordered = (points: readonly DeliveryMetricPoint[]) =>
  [...points].sort(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
  );

const aggregateCounter = (
  instances: ReadonlyMap<string, readonly DeliveryMetricPoint[]>,
) => {
  const increases = new Map<string, number>();
  let observedDelta = false;
  instances.forEach(points => {
    const samples = ordered(points);
    samples.forEach(sample => {
      if (!increases.has(sample.timestamp)) increases.set(sample.timestamp, 0);
    });
    for (let index = 1; index < samples.length; index += 1) {
      const previous = samples.at(index - 1);
      const sample = samples.at(index);
      if (previous == null || sample == null) {
        throw new Error('Delivery metric sample order is invalid');
      }
      const difference = sample.value - previous.value;
      increases.set(
        sample.timestamp,
        (increases.get(sample.timestamp) ?? 0) +
          (difference >= 0 ? difference : sample.value),
      );
      observedDelta = true;
    }
  });
  if (!observedDelta) return [];
  let cumulative = 0;
  return [...increases.entries()]
    .sort(([left], [right]) => Date.parse(left) - Date.parse(right))
    .map(([timestamp, increase]) => {
      cumulative += increase;
      return { timestamp, value: cumulative };
    });
};

const aggregateGauge = (
  instances: ReadonlyMap<string, readonly DeliveryMetricPoint[]>,
) => {
  const totals = new Map<string, number>();
  instances.forEach(points => {
    points.forEach(point => {
      totals.set(
        point.timestamp,
        (totals.get(point.timestamp) ?? 0) + point.value,
      );
    });
  });
  return [...totals.entries()]
    .sort(([left], [right]) => Date.parse(left) - Date.parse(right))
    .map(([timestamp, value]) => ({ timestamp, value }));
};

export const aggregateDeliveryMetricRows = (
  rows: readonly DeliveryMetricSnapshotRow[],
) => {
  const grouped = new Map<string, Map<string, DeliveryMetricPoint[]>>();
  rows.forEach(row => {
    const key = `${row.runtimeId}\0${row.metricName}\0${row.dataType}`;
    const instances =
      grouped.get(key) ?? new Map<string, DeliveryMetricPoint[]>();
    const points = instances.get(row.collectorInstanceId) ?? [];
    points.push({ timestamp: row.timestamp, value: row.value });
    instances.set(row.collectorInstanceId, points);
    grouped.set(key, instances);
  });
  return new Map(
    [...grouped.entries()].map(([key, instances]) => {
      const [, metricName = ''] = key.split('\0');
      return [
        key,
        CUMULATIVE_METRIC_NAMES.has(metricName)
          ? aggregateCounter(instances)
          : aggregateGauge(instances),
      ];
    }),
  );
};
