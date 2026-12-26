import { convertDateRangeToGranularityString } from '@hyperdx/common-utils/dist/core/utils';
import type { TMetricSource } from '@hyperdx/common-utils/dist/types';
import { Card, SimpleGrid, Stack, Text } from '@mantine/core';

import { convertV1ChartConfigToV2 } from '@/ChartUtils';
import { DBTimeChart } from '@/components/DBTimeChart';
import type { TimeChartSeries } from '@/types';
import {
  getChartColorError,
  getChartColorInfo,
  getChartColorWarning,
} from '@/utils';

type SeriesGroup = 'throughput' | 'errors' | 'queue';
type FleetMetricSeries = TimeChartSeries & { field: string };

const metricSeries = (
  field: string,
  displayName: string,
  aggFn: TimeChartSeries['aggFn'],
): FleetMetricSeries => ({
  type: 'time',
  table: 'metrics',
  field,
  displayName,
  aggFn,
  where: '',
  groupBy: ['service.instance.id'],
});

export const fleetHealthMetricSeries: Record<SeriesGroup, FleetMetricSeries[]> =
  {
    throughput: [
      metricSeries(
        'otelcol_receiver_accepted_log_records - Sum',
        'Accepted log records',
        'sum_rate',
      ),
      metricSeries(
        'otelcol_receiver_accepted_metric_points - Sum',
        'Accepted metric points',
        'sum_rate',
      ),
      metricSeries(
        'otelcol_receiver_accepted_spans - Sum',
        'Accepted spans',
        'sum_rate',
      ),
      metricSeries(
        'otelcol_exporter_sent_log_records - Sum',
        'Sent log records',
        'sum_rate',
      ),
      metricSeries(
        'otelcol_exporter_sent_metric_points - Sum',
        'Sent metric points',
        'sum_rate',
      ),
      metricSeries(
        'otelcol_exporter_sent_spans - Sum',
        'Sent spans',
        'sum_rate',
      ),
    ],
    errors: [
      metricSeries(
        'otelcol_exporter_send_failed_log_records - Sum',
        'Failed log records',
        'sum_rate',
      ),
      metricSeries(
        'otelcol_exporter_send_failed_metric_points - Sum',
        'Failed metric points',
        'sum_rate',
      ),
      metricSeries(
        'otelcol_exporter_send_failed_spans - Sum',
        'Failed spans',
        'sum_rate',
      ),
    ],
    queue: [
      metricSeries('otelcol_exporter_queue_size - Gauge', 'Queue size', 'avg'),
      metricSeries(
        'otelcol_exporter_queue_capacity - Gauge',
        'Queue capacity',
        'avg',
      ),
    ],
  };

export const buildFleetHealthChartConfigs = (
  metricSource: TMetricSource,
  dateRange: [Date, Date],
) => {
  const groupBy = `${metricSource.resourceAttributesExpression}['service.instance.id']`;
  const build = (series: FleetMetricSeries[]) =>
    convertV1ChartConfigToV2(
      {
        dateRange,
        granularity: convertDateRangeToGranularityString(dateRange),
        seriesReturnType: 'column',
        fillNulls: false,
        series: series.map(item => ({ ...item, groupBy: [groupBy] })),
      },
      { metric: metricSource },
    );
  return {
    throughput: build(fleetHealthMetricSeries.throughput),
    errors: build(fleetHealthMetricSeries.errors),
    queue: build(fleetHealthMetricSeries.queue),
  };
};

const ChartPanel = ({
  id,
  title,
  summary,
  accent,
  emptyMessage,
  chart,
}: {
  id: string;
  title: string;
  summary: string;
  accent: string;
  emptyMessage: string;
  chart: ReturnType<typeof convertV1ChartConfigToV2>;
}) => (
  <Card component="section" withBorder padding="md" aria-labelledby={id}>
    <Stack gap="xs">
      <Text component="h2" id={id} fw={600}>
        {title}
      </Text>
      <Text
        size="xs"
        c="var(--color-text-muted)"
        pl="xs"
        style={{ borderLeft: `3px solid ${accent}` }}
      >
        {summary}
      </Text>
      <div style={{ height: 280, minHeight: 240 }}>
        <DBTimeChart
          config={chart}
          emptyMessage={emptyMessage}
          showDisplaySwitcher={false}
          showLegend
          disableDrillDown
        />
      </div>
    </Stack>
  </Card>
);

export default function FleetHealthCharts({
  metricSource,
  dateRange,
}: {
  metricSource: TMetricSource;
  dateRange: [Date, Date];
}) {
  const configs = buildFleetHealthChartConfigs(metricSource, dateRange);
  const range = `${dateRange[0].toISOString()} – ${dateRange[1].toISOString()}`;
  return (
    <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="sm">
      <ChartPanel
        id="fleet-throughput-heading"
        title="Accepted and sent telemetry"
        summary={`Rates by collector identity for ${range}. A reported zero remains 0; a missing series remains missing.`}
        accent={getChartColorInfo()}
        emptyMessage="Accepted and sent metrics not reported"
        chart={configs.throughput}
      />
      <ChartPanel
        id="fleet-errors-heading"
        title="Exporter send failures"
        summary={`Failure rates by collector identity for ${range}. No series is not the same as zero failures.`}
        accent={getChartColorError()}
        emptyMessage="Exporter failure metrics not reported"
        chart={configs.errors}
      />
      <ChartPanel
        id="fleet-queue-heading"
        title="Exporter queue pressure"
        summary={`Queue size and capacity by collector identity for ${range}. Capacity is context, not a connectivity claim.`}
        accent={getChartColorWarning()}
        emptyMessage="Queue metrics not reported"
        chart={configs.queue}
      />
    </SimpleGrid>
  );
}
