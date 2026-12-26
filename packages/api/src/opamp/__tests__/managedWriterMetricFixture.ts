export const managedWriterMarkerPrefix = 'clicksec-writer-proof-';

export const managedWriterMarker = (prefix: string, suffix: string) =>
  `${managedWriterMarkerPrefix}${prefix}-${suffix}`;

export const managedWriterForgedAttribute = (foreignTeamId: string) => ({
  key: 'clicksec.team_id',
  value: { stringValue: foreignTeamId },
});

export const managedWriterMetricTables = [
  { key: 'gauges', table: 'otel_metrics_gauge', column: 'MetricName' },
  { key: 'sums', table: 'otel_metrics_sum', column: 'MetricName' },
  {
    key: 'histograms',
    table: 'otel_metrics_histogram',
    column: 'MetricName',
  },
  {
    key: 'exponentialHistograms',
    table: 'otel_metrics_exponential_histogram',
    column: 'MetricName',
  },
  { key: 'summaries', table: 'otel_metrics_summary', column: 'MetricName' },
] as const;

export const managedWriterMetricPayloads = (
  prefix: string,
  timestamp: string,
  foreignTeamId: string,
) => {
  const attributes = [managedWriterForgedAttribute(foreignTeamId)];
  return [
    {
      name: managedWriterMarker(prefix, 'gauge'),
      gauge: {
        dataPoints: [{ timeUnixNano: timestamp, asInt: '7', attributes }],
      },
    },
    {
      name: managedWriterMarker(prefix, 'sum'),
      sum: {
        aggregationTemporality: 2,
        isMonotonic: true,
        dataPoints: [
          {
            startTimeUnixNano: timestamp,
            timeUnixNano: timestamp,
            asInt: '11',
            attributes,
          },
        ],
      },
    },
    {
      name: managedWriterMarker(prefix, 'histogram'),
      histogram: {
        aggregationTemporality: 2,
        dataPoints: [
          {
            startTimeUnixNano: timestamp,
            timeUnixNano: timestamp,
            count: '1',
            sum: 13,
            bucketCounts: ['1'],
            explicitBounds: [],
            min: 13,
            max: 13,
            attributes,
          },
        ],
      },
    },
    {
      name: managedWriterMarker(prefix, 'exponential-histogram'),
      exponentialHistogram: {
        aggregationTemporality: 2,
        dataPoints: [
          {
            startTimeUnixNano: timestamp,
            timeUnixNano: timestamp,
            count: '1',
            sum: 17,
            scale: 0,
            zeroCount: '0',
            positive: { offset: 0, bucketCounts: ['1'] },
            negative: { offset: 0, bucketCounts: [] },
            min: 17,
            max: 17,
            attributes,
          },
        ],
      },
    },
    {
      name: managedWriterMarker(prefix, 'summary'),
      summary: {
        dataPoints: [
          {
            startTimeUnixNano: timestamp,
            timeUnixNano: timestamp,
            count: '1',
            sum: 19,
            quantileValues: [{ quantile: 0.5, value: 19 }],
            attributes,
          },
        ],
      },
    },
  ];
};
