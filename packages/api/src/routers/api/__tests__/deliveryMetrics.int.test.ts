import { MetricsDataType, SourceKind } from '@hyperdx/common-utils/dist/types';

import {
  bulkInsertData,
  DEFAULT_DATABASE,
  DEFAULT_METRICS_TABLE,
  getLoggedInAgent,
  getServer,
} from '@/fixtures';
import Connection from '@/models/connection';
import { MetricSource } from '@/models/source';
import Team from '@/models/team';
import { DELIVERY_METRIC_TENANT_LABEL } from '@/pipelines/deliveryMetrics';
import {
  DESTINATION_RUNTIME_IDENTITY_VERSION,
  DESTINATION_RUNTIME_SOURCE,
  destinationRuntimeIdentity,
} from '@/pipelines/destinationRuntimeIdentity';

const destinationId = '41000000-0000-4000-8000-000000000001';

const definition = {
  schemaVersion: 1,
  version: 1,
  name: 'Production metric reader',
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'external' }],
  destinations: [
    {
      destinationId,
      name: 'external',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: 'managed-gateway',
    },
  ],
};

const metricRow = (
  teamId: string,
  pipelineId: string,
  metric: string,
  timestamp: Date,
  value: number,
  dataType = '',
  collectorInstanceId = 'collector-test',
  startTime = timestamp,
) => ({
  ResourceAttributes: { 'service.instance.id': collectorInstanceId },
  ServiceName: 'otelcol',
  MetricName: metric,
  Attributes: {
    exporter: destinationRuntimeIdentity({
      role: 'edge',
      pipelineId,
      destinationId,
      destinationKind: 'otlp-http',
    }).runtimeId,
    [DELIVERY_METRIC_TENANT_LABEL]: teamId,
    clicksec_role: 'edge',
    clicksec_pipeline_id: pipelineId,
    clicksec_destination_id: destinationId,
    clicksec_runtime_source: DESTINATION_RUNTIME_SOURCE,
    clicksec_runtime_identity_version: DESTINATION_RUNTIME_IDENTITY_VERSION,
    clicksec_runtime_id: destinationRuntimeIdentity({
      role: 'edge',
      pipelineId,
      destinationId,
      destinationKind: 'otlp-http',
    }).runtimeId,
    ...(dataType === '' ? {} : { data_type: dataType }),
  },
  StartTimeUnix: startTime,
  TimeUnix: timestamp,
  Value: value,
});

const createMetricSource = async (teamId: string) => {
  const connection = await Connection.create({
    team: teamId,
    name: 'Delivery ClickHouse',
    host: process.env.CLICKHOUSE_HOST,
    username: process.env.CLICKHOUSE_USER,
    password: process.env.CLICKHOUSE_PASSWORD,
  });
  await MetricSource.create({
    team: teamId,
    name: 'Delivery Metrics',
    kind: SourceKind.Metric,
    connection: connection._id,
    from: { databaseName: DEFAULT_DATABASE, tableName: '' },
    timestampValueExpression: 'TimeUnix',
    resourceAttributesExpression: 'ResourceAttributes',
    metricTables: {
      [MetricsDataType.Gauge]: DEFAULT_METRICS_TABLE.GAUGE,
      [MetricsDataType.Sum]: DEFAULT_METRICS_TABLE.SUM,
    },
  });
};

describe('production delivery metric reader', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('reads fixed official series through the owning team metric source only', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const foreignTeam = await Team.create({ name: 'Foreign metrics team' });
    await createMetricSource(team._id.toString());
    const created = await agent.post('/pipelines').send(definition).expect(201);
    const end = new Date(Math.floor(Date.now() / 15_000) * 15_000);
    const start = new Date(end.getTime() - 15_000);
    const counters = [
      'otelcol_exporter_sent_log_records',
      'otelcol_exporter_send_failed_log_records',
      'otelcol_exporter_enqueue_failed_log_records',
    ];
    await bulkInsertData(
      `${DEFAULT_DATABASE}.${DEFAULT_METRICS_TABLE.SUM}`,
      counters.flatMap(metric => [
        metricRow(team._id.toString(), created.body.id, metric, start, 0),
        metricRow(team._id.toString(), created.body.id, metric, end, 0),
        metricRow(
          foreignTeam._id.toString(),
          created.body.id,
          metric,
          start,
          10,
        ),
        metricRow(foreignTeam._id.toString(), created.body.id, metric, end, 20),
      ]),
    );
    await bulkInsertData(`${DEFAULT_DATABASE}.${DEFAULT_METRICS_TABLE.GAUGE}`, [
      ...[start, end].map(timestamp =>
        metricRow(
          team._id.toString(),
          created.body.id,
          'otelcol_exporter_queue_size',
          timestamp,
          0,
        ),
      ),
      ...[start, end].map(timestamp =>
        metricRow(
          team._id.toString(),
          created.body.id,
          'otelcol_exporter_queue_capacity',
          timestamp,
          100,
        ),
      ),
      metricRow(
        foreignTeam._id.toString(),
        created.body.id,
        'otelcol_exporter_queue_size',
        end,
        99,
      ),
      ...[start, end].map(timestamp =>
        metricRow(
          team._id.toString(),
          created.body.id,
          'otelcol_exporter_in_flight_requests',
          timestamp,
          0,
          'logs',
        ),
      ),
    ]);

    const response = await agent
      .get(`/pipelines/${created.body.id}/delivery`)
      .expect(200);

    expect(response.body).toMatchObject({
      worstKnownAvailability: 'healthy',
      destinations: [
        {
          destinationId,
          availability: 'healthy',
          effectiveStatus: 'healthy',
          queue: { size: 0, capacity: 100, pressure: 0 },
          continuousBacklogAge: { status: 'clear', ageSeconds: 0 },
        },
      ],
    });
  });

  it('selects one deterministic latest sample per instance and bucket before aggregation', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await createMetricSource(team._id.toString());
    const created = await agent.post('/pipelines').send(definition).expect(201);
    const latestBucket = new Date(
      Math.floor(Date.now() / 15_000) * 15_000 - 15_000,
    );
    const baselineBucket = new Date(latestBucket.getTime() - 15_000);
    const at = (bucket: Date, seconds: number) =>
      new Date(bucket.getTime() + seconds * 1000);
    const counterStart = new Date(baselineBucket.getTime() - 60_000);
    const teamId = team._id.toString();
    const counterRow = (
      metric: string,
      timestamp: Date,
      value: number,
      instance: string,
      startTime = counterStart,
    ) =>
      metricRow(
        teamId,
        created.body.id,
        metric,
        timestamp,
        value,
        '',
        instance,
        startTime,
      );
    const gaugeRow = (
      metric: string,
      timestamp: Date,
      value: number,
      instance: string,
      dataType = '',
      startTime = counterStart,
    ) =>
      metricRow(
        teamId,
        created.body.id,
        metric,
        timestamp,
        value,
        dataType,
        instance,
        startTime,
      );
    const counters = [
      'otelcol_exporter_send_failed_log_records',
      'otelcol_exporter_enqueue_failed_log_records',
    ];
    await bulkInsertData(`${DEFAULT_DATABASE}.${DEFAULT_METRICS_TABLE.SUM}`, [
      counterRow(
        'otelcol_exporter_sent_log_records',
        at(baselineBucket, 1),
        10,
        'collector-a',
      ),
      counterRow(
        'otelcol_exporter_sent_log_records',
        at(baselineBucket, 8),
        20,
        'collector-a',
      ),
      counterRow(
        'otelcol_exporter_sent_log_records',
        at(baselineBucket, 8),
        100,
        'collector-b',
        new Date(counterStart.getTime() - 1000),
      ),
      counterRow(
        'otelcol_exporter_sent_log_records',
        at(baselineBucket, 8),
        105,
        'collector-b',
      ),
      counterRow(
        'otelcol_exporter_sent_log_records',
        at(latestBucket, 1),
        22,
        'collector-a',
      ),
      counterRow(
        'otelcol_exporter_sent_log_records',
        at(latestBucket, 8),
        23,
        'collector-a',
      ),
      counterRow(
        'otelcol_exporter_sent_log_records',
        at(latestBucket, 1),
        108,
        'collector-b',
      ),
      counterRow(
        'otelcol_exporter_sent_log_records',
        at(latestBucket, 8),
        109,
        'collector-b',
      ),
      ...counters.flatMap(metric =>
        ['collector-a', 'collector-b'].flatMap(instance => [
          counterRow(metric, at(baselineBucket, 8), 0, instance),
          counterRow(metric, at(latestBucket, 8), 0, instance),
        ]),
      ),
    ]);
    await bulkInsertData(`${DEFAULT_DATABASE}.${DEFAULT_METRICS_TABLE.GAUGE}`, [
      gaugeRow(
        'otelcol_exporter_queue_size',
        at(latestBucket, 1),
        9,
        'collector-a',
      ),
      gaugeRow(
        'otelcol_exporter_queue_size',
        at(latestBucket, 8),
        4,
        'collector-a',
      ),
      gaugeRow(
        'otelcol_exporter_queue_size',
        at(latestBucket, 1),
        8,
        'collector-b',
      ),
      gaugeRow(
        'otelcol_exporter_queue_size',
        at(latestBucket, 8),
        6,
        'collector-b',
      ),
      ...['collector-a', 'collector-b'].flatMap((instance, index) => [
        gaugeRow(
          'otelcol_exporter_queue_size',
          at(baselineBucket, 8),
          index + 1,
          instance,
        ),
        gaugeRow(
          'otelcol_exporter_queue_capacity',
          at(baselineBucket, 8),
          (index + 1) * 100,
          instance,
        ),
        gaugeRow(
          'otelcol_exporter_queue_capacity',
          at(latestBucket, 1),
          (index + 1) * 100,
          instance,
        ),
        gaugeRow(
          'otelcol_exporter_queue_capacity',
          at(latestBucket, 8),
          (index + 1) * 90,
          instance,
        ),
        gaugeRow(
          'otelcol_exporter_in_flight_requests',
          at(baselineBucket, 8),
          0,
          instance,
          'logs',
        ),
      ]),
      gaugeRow(
        'otelcol_exporter_in_flight_requests',
        at(latestBucket, 8),
        9,
        'collector-a',
        'logs',
        new Date(counterStart.getTime() - 1000),
      ),
      gaugeRow(
        'otelcol_exporter_in_flight_requests',
        at(latestBucket, 8),
        2,
        'collector-a',
        'logs',
      ),
      gaugeRow(
        'otelcol_exporter_in_flight_requests',
        at(latestBucket, 8),
        3,
        'collector-b',
        'logs',
      ),
    ]);

    const response = await agent
      .get(`/pipelines/${created.body.id}/delivery`)
      .expect(200);
    const destination = response.body.destinations[0];

    expect(destination.queue).toEqual({
      size: 10,
      capacity: 270,
      pressure: 10 / 270,
    });
    expect(destination.signals.logs.sent).toBe(7);
    expect(destination.signals.logs.throughputPerSecond).toBeCloseTo(7 / 15);
    expect(destination.signals.logs.failureEvidence.retry).toEqual({
      status: 'retrying',
      inFlightRequests: 5,
    });
  });
});
