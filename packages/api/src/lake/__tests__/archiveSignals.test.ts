import {
  archiveSignalSchema,
  restoreNativeArchiveRow,
} from '@/lake/archiveSignals';

describe('native archive signal fidelity', () => {
  it.each([
    [
      'logs',
      'otel_logs',
      'LogAttributes',
      {
        Timestamp: '2020-01-01 00:00:00.123456789',
        Body: 'raw',
        SeverityNumber: 13,
      },
    ],
    [
      'traces',
      'otel_traces',
      'SpanAttributes',
      {
        Timestamp: '2020-01-01 00:00:00.123456789',
        Duration: '9007199254740993',
        'Events.Name': ['exception'],
        'Links.TraceId': ['abc'],
      },
    ],
    [
      'metrics',
      'otel_metrics_histogram',
      'Attributes',
      {
        TimeUnix: '2020-01-01 00:00:00',
        Count: '9007199254740993',
        BucketCounts: ['5', '9007199254740993'],
        ExplicitBounds: [1, 2],
        AggregationTemporality: 2,
      },
    ],
    [
      'metrics',
      'otel_metrics_exponential_histogram',
      'Attributes',
      {
        TimeUnix: '2020-01-01 00:00:00',
        Scale: -3,
        ZeroCount: '5',
        PositiveBucketCounts: ['6'],
        NegativeBucketCounts: ['7'],
      },
    ],
    [
      'metrics',
      'otel_metrics_summary',
      'Attributes',
      {
        TimeUnix: '2020-01-01 00:00:00',
        'ValueAtQuantiles.Quantile': [0.5, 0.9],
        'ValueAtQuantiles.Value': [10, 20],
      },
    ],
  ] as const)(
    'preserves %s/%s native payload and historical event time',
    (signal, table, attributes, raw) => {
      const schema = archiveSignalSchema(signal, table);
      const row = {
        ...raw,
        [attributes]: {
          'clicksec.team_id': 'team',
          'clicksec.pipeline_id': 'pipe',
          safe: 'yes',
        },
        event_id: 'a'.repeat(64),
        identity_version: schema.identityVersion,
        team_id: 'team',
        pipeline_id: 'pipe',
        archive_signal: signal,
        archive_table: table,
        event_time: '2020-01-01 00:00:00',
        archive_version: 'clicksec-native-archive.v1',
      };
      const restored = restoreNativeArchiveRow(
        row,
        { teamId: 'team', pipelineId: 'pipe' },
        schema,
      );
      expect(restored).toEqual({
        ...raw,
        [attributes]: {
          'clicksec.team_id': 'team',
          'clicksec.pipeline_id': 'pipe',
          safe: 'yes',
        },
      });
    },
  );
  it('refuses a trace or metric row as a log and refuses foreign record markers', () => {
    const schema = archiveSignalSchema('logs', 'otel_logs');
    expect(() =>
      restoreNativeArchiveRow(
        { archive_signal: 'traces', archive_table: 'otel_traces' },
        { teamId: 'team', pipelineId: 'pipe' },
        schema,
      ),
    ).toThrow();
    expect(() =>
      restoreNativeArchiveRow(
        {
          archive_version: 'clicksec-native-archive.v1',
          archive_signal: 'logs',
          archive_table: 'otel_logs',
          identity_version: schema.identityVersion,
          team_id: 'team',
          pipeline_id: 'pipe',
          LogAttributes: {
            'clicksec.team_id': 'foreign',
            'clicksec.pipeline_id': 'pipe',
          },
        },
        { teamId: 'team', pipelineId: 'pipe' },
        schema,
      ),
    ).toThrow('ownership');
  });
});
