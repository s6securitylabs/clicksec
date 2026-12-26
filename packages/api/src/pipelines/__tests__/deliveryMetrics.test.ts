import { MetricsDataType } from '@hyperdx/common-utils/dist/types';

import {
  buildDeliveryMetricSnapshotQuery,
  DELIVERY_METRIC_TENANT_LABEL,
} from '@/pipelines/deliveryMetrics';
import { parseDeliveryMetricSnapshotRows } from '@/pipelines/deliveryMetricSnapshot';

const window = {
  start: '2026-08-31T12:00:00.000Z',
  end: '2026-08-31T12:05:00.000Z',
  sampleIntervalSeconds: 15,
};
const identity = {
  role: 'edge' as const,
  pipelineId: 'pipeline-a',
  destinationId: '40000000-0000-4000-8000-000000000001',
  destinationKind: 'otlp-http' as const,
};
const storage = {
  database: 'default',
  tables: {
    [MetricsDataType.Gauge]: 'otel_metrics_gauge',
    [MetricsDataType.Sum]: 'otel_metrics_sum',
  },
};

describe('production delivery metric snapshot query', () => {
  it('constructs one closed sum and gauge request with full provenance', () => {
    const built = buildDeliveryMetricSnapshotQuery(
      {
        teamId: '507f1f77bcf86cd799439011',
        pipelines: [
          {
            role: identity.role,
            pipelineId: identity.pipelineId,
            destinations: [
              {
                destinationId: identity.destinationId,
                destinationKind: identity.destinationKind,
                signals: ['logs'],
              },
            ],
          },
        ],
        window,
      },
      storage,
    );

    expect(built.query).toContain('UNION ALL');
    expect(built.query).toContain(
      `Attributes['${DELIVERY_METRIC_TENANT_LABEL}'] = {teamId:String}`,
    );
    expect(built.query).toContain(
      "Attributes['exporter'] = {runtimeId0:String}",
    );
    expect(built.query).toContain(
      "Attributes['clicksec_role'] = {role0:String}",
    );
    expect(built.query).toContain(
      "Attributes['clicksec_pipeline_id'] = {pipelineId0:String}",
    );
    expect(built.query).toContain(
      "Attributes['clicksec_destination_id'] = {destinationId0:String}",
    );
    expect(built.query).toContain(
      "Attributes['clicksec_runtime_source'] = {runtimeSource:String}",
    );
    expect(built.query).toContain(
      "Attributes['clicksec_runtime_identity_version'] = {runtimeIdentityVersion:String}",
    );
    expect(built.query).toContain(
      "Attributes['clicksec_runtime_id'] = {runtimeId0:String}",
    );
    expect(built.query).toContain(
      "ResourceAttributes['service.instance.id'] AS collectorInstanceId",
    );
    expect(built.query).toContain(
      'GROUP BY runtimeId, collectorInstanceId, metricName, dataType, timestampMs',
    );
    expect(
      built.query.match(
        /argMax\(Value, tuple\(TimeUnix, StartTimeUnix, Value\)\) AS value/g,
      ),
    ).toHaveLength(2);
    expect(built.query).not.toContain('sum(value)');
    expect(built.query).toContain('LIMIT {rowLimit:Int64}');
    expect(built.query_params).toMatchObject({
      database: 'default',
      gaugeTable: 'otel_metrics_gauge',
      sumTable: 'otel_metrics_sum',
      teamId: '507f1f77bcf86cd799439011',
      role0: 'edge',
      pipelineId0: 'pipeline-a',
      destinationId0: identity.destinationId,
      runtimeId0:
        'otlp_http/edge-pipeline-a-40000000-0000-4000-8000-000000000001',
      runtimeSource: 'collector-self-telemetry',
      runtimeIdentityVersion: 'destination-v1',
      startMs: Date.parse(window.start),
      endMs: Date.parse(window.end),
      rowLimit: 4_033,
    });
    expect(built.query_params.sumMetrics).toEqual(
      expect.arrayContaining([
        'otelcol_exporter_sent_log_records',
        'otelcol_exporter_send_failed_log_records',
        'otelcol_exporter_enqueue_failed_log_records',
      ]),
    );
    expect(built.query_params.gaugeMetrics).toEqual(
      expect.arrayContaining([
        'otelcol_exporter_in_flight_requests',
        'otelcol_exporter_queue_size',
        'otelcol_exporter_queue_capacity',
      ]),
    );
    expect(JSON.stringify(built)).not.toContain('queryFromClient');
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['ambiguous', 'collector-a\0collector-b'],
  ])('fails closed for %s Collector instance identity', (_case, instanceId) => {
    const input = {
      teamId: '507f1f77bcf86cd799439011',
      pipelines: [
        {
          role: identity.role,
          pipelineId: identity.pipelineId,
          destinations: [
            {
              destinationId: identity.destinationId,
              destinationKind: identity.destinationKind,
              signals: ['logs'] as const,
            },
          ],
        },
      ],
      window,
    };
    const row = {
      runtimeId:
        'otlp_http/edge-pipeline-a-40000000-0000-4000-8000-000000000001',
      metricName: 'otelcol_exporter_sent_log_records',
      dataType: '',
      timestampMs: Date.parse(window.end),
      value: 1,
      ...(instanceId === undefined ? {} : { collectorInstanceId: instanceId }),
    };

    expect(parseDeliveryMetricSnapshotRows([row], input)).toEqual({
      status: 'unavailable',
      reason: 'query-failed',
    });
  });

  it('preserves one selected bucket sample for each Collector instance', () => {
    const runtimeId =
      'otlp_http/edge-pipeline-a-40000000-0000-4000-8000-000000000001';
    const input = {
      teamId: '507f1f77bcf86cd799439011',
      pipelines: [
        {
          role: identity.role,
          pipelineId: identity.pipelineId,
          destinations: [
            {
              destinationId: identity.destinationId,
              destinationKind: identity.destinationKind,
              signals: ['logs'] as const,
            },
          ],
        },
      ],
      window,
    };
    const rows = ['collector-a', 'collector-b'].map(
      (collectorInstanceId, index) => ({
        runtimeId,
        collectorInstanceId,
        metricName: 'otelcol_exporter_queue_size',
        dataType: '',
        timestampMs: Date.parse(window.end),
        value: index + 1,
      }),
    );

    expect(parseDeliveryMetricSnapshotRows(rows, input)).toEqual({
      status: 'available',
      rows: rows.map(row => ({
        ...row,
        timestamp: window.end,
        timestampMs: undefined,
      })),
    });
  });

  it('rejects any non-15-second range instead of claiming false precision', () => {
    expect(() =>
      buildDeliveryMetricSnapshotQuery(
        {
          teamId: '507f1f77bcf86cd799439011',
          pipelines: [
            {
              role: identity.role,
              pipelineId: identity.pipelineId,
              destinations: [
                {
                  destinationId: identity.destinationId,
                  destinationKind: identity.destinationKind,
                  signals: ['logs'],
                },
              ],
            },
          ],
          window: { ...window, sampleIntervalSeconds: 30 },
        },
        storage,
      ),
    ).toThrow('15-second delivery metric window');
  });

  it('rejects more than eight destinations or duplicate signals', () => {
    const destination = {
      destinationId: identity.destinationId,
      destinationKind: identity.destinationKind,
      signals: ['logs'] as const,
    };

    expect(() =>
      buildDeliveryMetricSnapshotQuery(
        {
          teamId: '507f1f77bcf86cd799439011',
          pipelines: [
            {
              role: identity.role,
              pipelineId: identity.pipelineId,
              destinations: Array.from({ length: 9 }, (_, index) => ({
                ...destination,
                destinationId: `${index}`,
              })),
            },
          ],
          window,
        },
        storage,
      ),
    ).toThrow('bounded delivery metric snapshot');
    expect(() =>
      buildDeliveryMetricSnapshotQuery(
        {
          teamId: '507f1f77bcf86cd799439011',
          pipelines: [
            {
              role: identity.role,
              pipelineId: identity.pipelineId,
              destinations: [{ ...destination, signals: ['logs', 'logs'] }],
            },
          ],
          window,
        },
        storage,
      ),
    ).toThrow('bounded delivery metric snapshot');
  });

  it('bounds a Fleet batch to sixteen pipelines with eight destinations each', () => {
    const pipelines = Array.from({ length: 16 }, (_, pipelineIndex) => ({
      role: identity.role,
      pipelineId: `pipeline-${pipelineIndex}`,
      destinations: Array.from({ length: 8 }, (_, destinationIndex) => ({
        destinationId: `40000000-0000-4000-8000-${destinationIndex
          .toString()
          .padStart(12, '0')}`,
        destinationKind: identity.destinationKind,
        signals: ['logs'] as const,
      })),
    }));
    const built = buildDeliveryMetricSnapshotQuery(
      {
        teamId: '507f1f77bcf86cd799439011',
        pipelines,
        window,
      },
      storage,
    );

    expect(
      Object.keys(built.query_params).filter(key => /^runtimeId\d+$/.test(key)),
    ).toHaveLength(16 * 8);

    expect(() =>
      buildDeliveryMetricSnapshotQuery(
        {
          teamId: '507f1f77bcf86cd799439011',
          pipelines: [
            ...pipelines,
            { ...pipelines[0], pipelineId: 'pipeline-16' },
          ],
          window,
        },
        storage,
      ),
    ).toThrow('bounded delivery metric snapshot');
  });
});
