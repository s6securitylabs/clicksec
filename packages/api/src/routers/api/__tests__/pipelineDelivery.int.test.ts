import mongoose from 'mongoose';

import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import Team from '@/models/team';
import User from '@/models/user';
import {
  type DeliveryMetricReader,
  type DeliveryMetricSnapshotQuery,
  setDeliveryMetricReaderForTests,
} from '@/pipelines/deliveryMetrics';
import { destinationRuntimeIdentity } from '@/pipelines/destinationRuntimeIdentity';
import { PIPELINE_REFUSAL_MESSAGES } from '@/pipelines/queueLifecycleService';

const DESTINATION_ID = '40000000-0000-4000-8000-000000000001';

const definition = (
  name: string,
  overrides: Readonly<Record<string, unknown>> = {},
) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'external' }],
  destinations: [
    {
      destinationId: DESTINATION_ID,
      name: 'external',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs', 'traces'],
      endpoint: 'managed-gateway',
    },
  ],
  ...overrides,
});

const deliveryEventCount = async () => {
  const database = mongoose.connection.db;
  if (database == null) throw new Error('Expected a MongoDB connection');
  return database.collection('pipelinedeliveryevents').countDocuments();
};

const createTeamSession = async (
  server: ReturnType<typeof getServer>,
  teamId: string,
) => {
  const email = `pipeline-delivery-${teamId}@example.test`;
  const password = 'throwaway-delivery-password';
  const register = Reflect.get(User, 'register');
  if (typeof register !== 'function') {
    throw new Error('passport-local-mongoose register helper is unavailable');
  }
  await Reflect.apply(register, User, [
    new User({ email, name: 'Delivery reader', team: teamId }),
    password,
  ]);
  const agent = getAgent(server);
  await agent.post('/login/password').send({ email, password }).expect(303);
  return agent;
};

describe('pipeline delivery API', () => {
  const server = getServer();
  const reads: DeliveryMetricSnapshotQuery[] = [];
  let queueSize = 0;
  const reader: DeliveryMetricReader = {
    readSnapshot: async query => {
      reads.push(query);
      const endMs = Date.parse(query.window.end);
      const rows = query.pipelines.flatMap(pipeline =>
        pipeline.destinations.flatMap(destination => {
          const runtimeId = destinationRuntimeIdentity({
            role: pipeline.role,
            pipelineId: pipeline.pipelineId,
            destinationId: destination.destinationId,
            destinationKind: destination.destinationKind,
          }).runtimeId;
          const metrics = [
            ['otelcol_exporter_sent_log_records', ''],
            ['otelcol_exporter_send_failed_log_records', ''],
            ['otelcol_exporter_enqueue_failed_log_records', ''],
            ['otelcol_exporter_sent_spans', ''],
            ['otelcol_exporter_send_failed_spans', ''],
            ['otelcol_exporter_enqueue_failed_spans', ''],
            ['otelcol_exporter_in_flight_requests', 'logs'],
            ['otelcol_exporter_in_flight_requests', 'traces'],
            ['otelcol_exporter_queue_size', ''],
            ['otelcol_exporter_queue_capacity', ''],
          ] as const;
          return metrics.flatMap(([metricName, dataType]) =>
            [endMs - 15_000, endMs].map(timestampMs => ({
              runtimeId,
              collectorInstanceId: 'collector-test',
              metricName,
              dataType,
              timestamp: new Date(timestampMs).toISOString(),
              value:
                metricName === 'otelcol_exporter_queue_capacity'
                  ? 100
                  : metricName === 'otelcol_exporter_queue_size'
                    ? queueSize
                    : 0,
            })),
          );
        }),
      );
      return { status: 'available', rows };
    },
  };

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(() => {
    reads.length = 0;
    queueSize = 0;
    setDeliveryMetricReaderForTests(reader);
  });

  afterEach(async () => {
    setDeliveryMetricReaderForTests();
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('maps the authenticated pipeline destination to fixed server query templates', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const created = await agent
      .post('/pipelines')
      .send(definition('Delivery status pipeline'))
      .expect(201);

    const response = await agent
      .get(`/pipelines/${created.body.id}/delivery`)
      .expect(200);

    expect(response.body).toMatchObject({
      pipelineId: created.body.id,
      worstKnownAvailability: 'healthy',
      telemetry: {
        status: 'complete',
        unknown: false,
        snapshot: { status: 'available', provenance: 'advisory' },
      },
      destinations: [
        {
          destinationId: DESTINATION_ID,
          name: 'external',
          kind: 'otlp-http',
          enabled: true,
          availability: 'healthy',
          effectiveStatus: 'healthy',
          signals: {
            logs: {
              sent: 0,
              throughputPerSecond: 0,
              failureEvidence: {
                retry: { status: 'idle', inFlightRequests: 0 },
                terminal: { status: 'clear', failed: 0 },
                overflow: {
                  status: 'clear',
                  dropped: 0,
                  payloadRecoverable: false,
                  genericPayloadDlq: false,
                },
              },
            },
            traces: {
              sent: 0,
              throughputPerSecond: 0,
              failureEvidence: {
                retry: { status: 'idle', inFlightRequests: 0 },
                terminal: { status: 'clear', failed: 0 },
                overflow: {
                  status: 'clear',
                  dropped: 0,
                  payloadRecoverable: false,
                  genericPayloadDlq: false,
                },
              },
            },
          },
          queue: { size: 0, capacity: 100, pressure: 0 },
          telemetry: {
            completeness: 'complete',
            freshness: 'fresh',
            observedAt: expect.any(String),
          },
          continuousBacklogAge: {
            status: 'clear',
            ageSeconds: 0,
            lowerBound: false,
            observedAt: expect.any(String),
            precisionSeconds: 15,
            window: {
              start: expect.any(String),
              end: expect.any(String),
              sampleIntervalSeconds: 15,
            },
          },
        },
      ],
    });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({
      teamId: team._id.toString(),
      pipelines: [
        {
          role: 'edge',
          pipelineId: created.body.id,
          destinations: [
            {
              destinationId: DESTINATION_ID,
              destinationKind: 'otlp-http',
              signals: ['logs', 'traces'],
            },
          ],
        },
      ],
    });
  });

  it.each(['query', 'promql', 'exporterId'])(
    'rejects caller-controlled %s without reading metrics',
    async field => {
      const { agent } = await getLoggedInAgent(server);
      const created = await agent
        .post('/pipelines')
        .send(definition(`Reject ${field}`))
        .expect(201);

      await agent
        .get(`/pipelines/${created.body.id}/delivery`)
        .query({ [field]: 'otelcol_exporter_queue_size' })
        .expect(400);
      expect(reads).toHaveLength(0);
    },
  );

  it('returns the same 404 for a foreign-team pipeline before any metric read', async () => {
    const { agent: owner } = await getLoggedInAgent(server);
    const created = await owner
      .post('/pipelines')
      .send(definition('Tenant boundary'))
      .expect(201);
    const otherTeam = await Team.create({ name: 'Delivery Team B' });
    const foreign = await createTeamSession(server, otherTeam._id.toString());

    await foreign.get(`/pipelines/${created.body.id}/delivery`).expect(404);
    expect(reads).toHaveLength(0);
  });

  it('requires authentication before reading metrics', async () => {
    await getAgent(server)
      .get('/pipelines/507f1f77bcf86cd799439011/delivery')
      .expect(401);
    expect(reads).toHaveLength(0);
  });

  it.each(['disable', 'delete'] as const)(
    'returns drain-required without consulting advisory metrics before destination %s',
    async operation => {
      const { agent } = await getLoggedInAgent(server);
      const created = await agent
        .post('/pipelines')
        .send(definition(`Backlog ${operation}`))
        .expect(201);
      queueSize = 7;
      reads.length = 0;

      const response =
        operation === 'delete'
          ? await agent
              .delete(`/pipelines/${created.body.id}`)
              .send({ expectedVersion: 1 })
              .expect(409)
          : await agent
              .put(`/pipelines/${created.body.id}`)
              .send(definition(`Backlog ${operation}`, { enabled: false }))
              .expect(409);

      expect(response.body).toEqual({
        message: PIPELINE_REFUSAL_MESSAGES['on-edge'],
        reason: 'phase8-drain-required',
      });
      expect(reads).toHaveLength(0);
    },
  );

  it.each(['update', 'delete'] as const)(
    'rejects forceDiscard as an unknown strict field on %s with no ledger write',
    async operation => {
      const { agent } = await getLoggedInAgent(server);
      const created = await agent
        .post('/pipelines')
        .send(definition(`Unknown force discard ${operation}`))
        .expect(201);
      reads.length = 0;

      if (operation === 'update') {
        await agent
          .put(`/pipelines/${created.body.id}`)
          .send(
            definition(`Unknown force discard ${operation}`, {
              enabled: false,
              forceDiscard: {
                confirmationToken: 'discard-v1:obsolete',
                reason: 'This field is no longer accepted',
              },
            }),
          )
          .expect(400);
      } else {
        await agent
          .delete(`/pipelines/${created.body.id}`)
          .send({
            expectedVersion: 1,
            forceDiscard: {
              confirmationToken: 'discard-v1:obsolete',
              reason: 'This field is no longer accepted',
            },
          })
          .expect(400);
      }

      const unchanged = await agent
        .get(`/pipelines/${created.body.id}`)
        .expect(200);
      expect(unchanged.body).toMatchObject({ enabled: true, version: 1 });
      expect(reads).toHaveLength(0);
      expect(await deliveryEventCount()).toBe(0);
    },
  );
});
