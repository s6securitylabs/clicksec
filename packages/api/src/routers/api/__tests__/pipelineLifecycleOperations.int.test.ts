import { createHash } from 'node:crypto';

import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { deriveLakeLayout } from '@/lake/layout';
import { HttpLakeCatalogClient } from '@/lake/productionLakeReader';
import {
  MongoProductionReplayWorkerStore,
  runProductionReplayWorkerOnce,
} from '@/lifecycle/productionReplayWorker';
import type { ReplayCoordinatorDependencies } from '@/lifecycle/replayCoordinator';
import Team from '@/models/team';
import User from '@/models/user';
import { PIPELINE_REFUSAL_MESSAGES } from '@/pipelines/queueLifecycleService';

const definition = (name: string) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'clickhouse' }],
  destinations: [
    {
      destinationId: '60000000-0000-4000-8000-000000000001',
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
  ],
});

const request = (overrides: Record<string, unknown> = {}) => ({
  kind: 'mutation',
  expectedPipelineVersion: 1,
  idempotencyKey: 'lifecycle-request-0001',
  reason: 'Change the durable delivery destination safely',
  deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
  target: {
    kind: 'pipeline-revision',
    revision: 2,
    digest: 'a'.repeat(64),
  },
  ...overrides,
});

describe('pipeline lifecycle operation API', () => {
  const server = getServer();

  beforeAll(async () => server.start());
  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  it('creates one durable requested operation without changing the pipeline', async () => {
    const { agent, team, user } = await getLoggedInAgent(server);
    const pipeline = await agent
      .post('/pipelines')
      .send(definition('Lifecycle'))
      .expect(201);
    const response = await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);

    expect(response.body).toMatchObject({
      teamId: team._id.toString(),
      pipelineId: pipeline.body.id,
      actor: { userId: user._id.toString(), email: user.email },
      reason: 'Change the durable delivery destination safely',
      kind: 'mutation',
      state: 'requested',
      stateVersion: 1,
      expectedPipelineVersion: 1,
      active: true,
      history: [
        {
          from: null,
          to: 'requested',
          stateVersion: 1,
        },
      ],
    });
    expect(response.body).not.toHaveProperty('payload');
    expect(JSON.stringify(response.body)).not.toMatch(
      /credential|secret|rawBytes/,
    );

    const unchanged = await agent
      .get(`/pipelines/${pipeline.body.id}`)
      .expect(200);
    expect(unchanged.body.version).toBe(1);
  });

  it('returns the same operation for exact idempotence and conflicts on changed intent', async () => {
    const { agent } = await getLoggedInAgent(server);
    const pipeline = await agent
      .post('/pipelines')
      .send(definition('Idempotent'))
      .expect(201);
    const first = await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);
    const repeated = await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(200);
    expect(repeated.body.id).toBe(first.body.id);

    await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request({ reason: 'Different bounded reason' }))
      .expect(409, {
        message: 'Lifecycle operation conflicts with existing intent',
        reason: 'lifecycle-intent-conflict',
      });
  });

  it('atomically refuses a second active operation and a stale pipeline version', async () => {
    const { agent } = await getLoggedInAgent(server);
    const pipeline = await agent
      .post('/pipelines')
      .send(definition('One active'))
      .expect(201);
    await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);
    await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request({ idempotencyKey: 'lifecycle-request-0002' }))
      .expect(409, {
        message: 'Another lifecycle operation is active',
        reason: 'lifecycle-operation-active',
      });

    const second = await agent
      .post('/pipelines')
      .send(definition('Stale version'))
      .expect(201);
    await agent
      .post(`/pipelines/${second.body.id}/lifecycle-operations`)
      .send(
        request({
          idempotencyKey: 'lifecycle-request-stale',
          expectedPipelineVersion: 2,
        }),
      )
      .expect(409, {
        message: 'Pipeline version changed',
        reason: 'pipeline-version-conflict',
      });
  });

  it('authorizes before disclosing a foreign pipeline or operation', async () => {
    const first = await getLoggedInAgent(server);
    const pipeline = await first.agent
      .post('/pipelines')
      .send(definition('Foreign lifecycle'))
      .expect(201);
    const operation = await first.agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);

    const secondTeam = await Team.create({ name: 'Other operation team' });
    const email = 'lifecycle-other@example.test';
    await Reflect.apply(Reflect.get(User, 'register'), User, [
      new User({
        email,
        name: 'Other',
        team: secondTeam._id,
        lifecycleOperator: true,
      }),
      'throwaway-lifecycle-password',
    ]);
    const second = getAgent(server);
    await second
      .post('/login/password')
      .send({ email, password: 'throwaway-lifecycle-password' })
      .expect(303);

    await second
      .get(
        `/pipelines/${pipeline.body.id}/lifecycle-operations/${operation.body.id}`,
      )
      .expect(404);
    await second
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(404);
    await getAgent(server)
      .get(
        `/pipelines/${pipeline.body.id}/lifecycle-operations/${operation.body.id}`,
      )
      .expect(401);
  });

  it('allows the same idempotency key in another tenant', async () => {
    const first = await getLoggedInAgent(server);
    const firstPipeline = await first.agent
      .post('/pipelines')
      .send(definition('First tenant'))
      .expect(201);
    await first.agent
      .post(`/pipelines/${firstPipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);

    const secondTeam = await Team.create({ name: 'Isolated operation team' });
    const email = 'lifecycle-isolated@example.test';
    await Reflect.apply(Reflect.get(User, 'register'), User, [
      new User({
        email,
        name: 'Isolated',
        team: secondTeam._id,
        lifecycleOperator: true,
      }),
      'throwaway-isolated-password',
    ]);
    const second = getAgent(server);
    await second
      .post('/login/password')
      .send({ email, password: 'throwaway-isolated-password' })
      .expect(303);
    const secondPipeline = await second
      .post('/pipelines')
      .send(definition('Second tenant'))
      .expect(201);
    const response = await second
      .post(`/pipelines/${secondPipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);
    expect(response.body.teamId).toBe(secondTeam._id.toString());
  });

  it('denies lifecycle mutations to an authenticated team member without operator authority', async () => {
    const owner = await getLoggedInAgent(server);
    const pipeline = await owner.agent
      .post('/pipelines')
      .send(definition('Privileged lifecycle'))
      .expect(201);
    const created = await owner.agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);

    const email = 'ordinary-lifecycle-member@example.test';
    await Reflect.apply(Reflect.get(User, 'register'), User, [
      new User({
        email,
        name: 'Ordinary lifecycle member',
        team: owner.team._id,
      }),
      'throwaway-ordinary-password',
    ]);
    const ordinary = getAgent(server);
    await ordinary
      .post('/login/password')
      .send({ email, password: 'throwaway-ordinary-password' })
      .expect(303);
    // A member with no stored role is an analyst, so the route permission
    // policy (pipeline:write needs operator) refuses first. The guarded
    // mutation service's own role check, behind this policy, is covered in
    // pipelineLifecycleMutations.int.test.ts.
    const denial = {
      message: 'Your team role does not permit this operation',
    };
    await ordinary
      .put(`/pipelines/${pipeline.body.id}`)
      .send({ ...definition('Privileged lifecycle'), enabled: false })
      .expect(403, denial);
    await ordinary
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request({ idempotencyKey: 'ordinary-create-denied' }))
      .expect(403, denial);
    await ordinary
      .post(
        `/pipelines/${pipeline.body.id}/lifecycle-operations/${created.body.id}/cancel`,
      )
      .send({ reason: 'Attempted cancellation without operator authority' })
      .expect(403, denial);
    await ordinary
      .post(
        `/pipelines/${pipeline.body.id}/lifecycle-operations/${created.body.id}/lost-members`,
      )
      .send({
        member: { gatewayId: 'gateway-a', incarnation: 'incarnation-a' },
        reason: 'Attempted reconciliation without operator authority',
      })
      .expect(403, denial);
  });

  it.each([
    [{ kind: 'force' }],
    [{ reason: '' }],
    [{ idempotencyKey: 'x' }],
    [{ deadline: 'not-a-date' }],
    [{ target: { kind: 'pipeline-revision', revision: 2, digest: 'raw' } }],
    [{ unexpected: true }],
  ])('rejects unbounded operation input %#', async patch => {
    const { agent } = await getLoggedInAgent(server);
    const pipeline = await agent
      .post('/pipelines')
      .send(definition('Invalid'))
      .expect(201);
    await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request(patch))
      .expect(400);
  });

  it('lists bounded operation history and records cancellation intent', async () => {
    const { agent } = await getLoggedInAgent(server);
    const pipeline = await agent
      .post('/pipelines')
      .send(definition('List and cancel'))
      .expect(201);
    const created = await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);

    const listed = await agent
      .get(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .expect(200);
    expect(listed.body).toMatchObject({
      operations: [{ id: created.body.id, state: 'requested' }],
      nextCursor: null,
    });

    const cancelled = await agent
      .post(
        `/pipelines/${pipeline.body.id}/lifecycle-operations/${created.body.id}/cancel`,
      )
      .send({ reason: 'The intended destination is no longer required' })
      .expect(202);
    expect(cancelled.body).toMatchObject({
      id: created.body.id,
      state: 'requested',
      cancel: { reason: 'The intended destination is no longer required' },
    });
  });

  it('does not let operation creation bypass the existing mutation guard', async () => {
    const { agent } = await getLoggedInAgent(server);
    const pipeline = await agent
      .post('/pipelines')
      .send(definition('Guard remains'))
      .expect(201);
    await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(request())
      .expect(201);
    await agent
      .put(`/pipelines/${pipeline.body.id}`)
      .send({
        ...definition('Guard remains'),
        version: 1,
        destinations: [
          {
            destinationId: '60000000-0000-4000-8000-000000000002',
            name: 'clickhouse',
            kind: 'clickhouse',
            enabled: true,
            signals: ['logs'],
          },
        ],
      })
      .expect(409, {
        message: PIPELINE_REFUSAL_MESSAGES['on-gateway'],
        reason: 'phase8-drain-required',
      });
  });

  it('refuses to create an inert replay when the production worker is disabled', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const pipeline = await agent
      .post('/pipelines')
      .send(definition('Replay capability truth'))
      .expect(201);
    await agent
      .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
      .send(
        request({
          kind: 'replay',
          target: { kind: 'replay-range', digest: 'b'.repeat(64) },
          horizon: {
            profile: 'durable-long',
            owner: {
              teamId: team._id.toString(),
              pipelineId: pipeline.body.id,
              fenceEpoch: 1,
            },
            identity: {
              version: 'clicksec.event-id.v1',
              hash: 'c'.repeat(64),
              count: 1,
            },
            destination: {
              kind: 'clickhouse',
              destinationId: '60000000-0000-4000-8000-000000000001',
              duplicatePolicy: 'exact-id-logical',
            },
            source: {
              kind: 'archive',
              namespace: 'clicksec_000000000000000000000000',
              table: 'logs_v1',
              snapshotId: '42',
              start: '2026-09-03T20:00:00.000Z',
              end: '2026-09-03T21:00:00.000Z',
              filters: [],
            },
          },
        }),
      )
      .expect(409, {
        message: 'Replay and restore are not configured for this deployment',
        reason: 'lifecycle-runtime-unavailable',
      });
  });

  it('runs an authenticated replay request through the durable background worker', async () => {
    const originalEnv = { ...process.env };
    process.env = {
      ...process.env,
      CLICKSEC_REPLAY_WORKER_ENABLED: 'true',
      CLICKSEC_LAKE_READER_ENABLED: 'true',
      CLICKSEC_REPLAY_KAFKA_BROKERS: 'configured-for-integration',
      CLICKSEC_REPLAY_CLICKHOUSE_URL: 'configured-for-integration',
      CLICKSEC_LAKE_CLICKHOUSE_URL: 'configured-for-integration',
      CLICKSEC_LAKE_STORAGE_ENDPOINT: 'http://lake-storage.invalid',
      CLICKSEC_LAKE_STORAGE_BUCKET: 'integration-lake',
      CLICKSEC_LAKE_STORAGE_ACCESS_KEY: 'configured-for-integration',
      CLICKSEC_LAKE_STORAGE_SECRET_KEY: 'configured-for-integration',
      CLICKSEC_LAKE_CATALOG_URL: 'http://lake-catalog.invalid',
      CLICKSEC_LAKE_WAREHOUSE_ID: 'configured-for-integration',
    };
    // A durable-long replay pins the archive snapshot's immutable metadata
    // before recording intent. This stack has no lake catalog, so the
    // catalog's table record is supplied; the pinning checks still run.
    const catalogTable = jest.spyOn(HttpLakeCatalogClient.prototype, 'table');
    try {
      const { agent, team } = await getLoggedInAgent(server);
      const tableLocation = `s3://integration-lake/${
        deriveLakeLayout({
          teamId: team._id.toString(),
          pipelineId: 'unused',
        }).objectPrefix
      }/`;
      catalogTable.mockImplementation(async () => ({
        location: tableLocation,
        snapshotId: '42',
        metadataLocation: `${tableLocation}metadata/00001.metadata.json`,
        observedAt: new Date().toISOString(),
      }));
      const pipeline = await agent
        .post('/pipelines')
        .send(definition('Replay worker path'))
        .expect(201);
      const eventId = '1'.repeat(64);
      const identityHash = createHash('sha256').update(eventId).digest('hex');
      const created = await agent
        .post(`/pipelines/${pipeline.body.id}/lifecycle-operations`)
        .send(
          request({
            kind: 'replay',
            target: { kind: 'replay-range', digest: 'b'.repeat(64) },
            horizon: {
              profile: 'durable-long',
              owner: {
                teamId: team._id.toString(),
                pipelineId: pipeline.body.id,
                fenceEpoch: 1,
              },
              identity: {
                version: 'clicksec.event-id.v1',
                hash: identityHash,
                count: 1,
              },
              destination: {
                kind: 'clickhouse',
                destinationId: '60000000-0000-4000-8000-000000000001',
                duplicatePolicy: 'exact-id-logical',
              },
              source: {
                kind: 'archive',
                namespace: deriveLakeLayout({
                  teamId: team._id.toString(),
                  pipelineId: pipeline.body.id,
                }).namespace,
                table: 'logs_v1',
                snapshotId: '42',
                start: '2026-09-03T20:00:00.000Z',
                end: '2026-09-03T21:00:00.000Z',
                filters: [],
              },
            },
          }),
        )
        .expect(201);
      const dependencies: ReplayCoordinatorDependencies = {
        lock: { acquire: async () => 'acquired' },
        source: {
          read: async () => [
            {
              teamId: team._id.toString(),
              pipelineId: pipeline.body.id,
              eventId,
              eventIdVersion: 'clicksec.event-id.v1',
              bytes: 32,
            },
          ],
        },
        commands: {
          find: async () => undefined,
          persistIntent: async () => undefined,
          markIssued: async () => undefined,
          markAmbiguous: async () => undefined,
          persistReceipt: async () => undefined,
        },
        destination: {
          deliver: async () => ({ status: 'found', remoteIdentity: 'part-1' }),
          lookup: async () => ({ status: 'found', remoteIdentity: 'part-1' }),
          reconcile: async () => ({
            status: 'matched',
            accepted: 1,
            rejected: 0,
          }),
        },
      };
      await expect(
        runProductionReplayWorkerOnce({
          store: new MongoProductionReplayWorkerStore(),
          workerId: 'integration-worker',
          now: new Date(),
          dependenciesFor: async () => dependencies,
        }),
      ).resolves.toBe(true);
      const completed = await agent
        .get(
          `/pipelines/${pipeline.body.id}/lifecycle-operations/${created.body.id}`,
        )
        .expect(200);
      expect(completed.body).toMatchObject({
        state: 'completed',
        active: false,
      });
      expect(completed.body.horizon.finalReceipt).toMatchObject({
        accepted: 1,
        replayed: 1,
        rejected: 0,
        finalReconciliation: 'matched',
      });
      expect(catalogTable).toHaveBeenCalledTimes(1);
    } finally {
      catalogTable.mockRestore();
      process.env = originalEnv;
    }
  });
});
