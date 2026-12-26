import mongoose from 'mongoose';

import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';
import { AGENT_STALE_AFTER_MS } from '@/fleet/agentStatus';
import { AgentModel, type IAgent } from '@/models/agent';
import Team from '@/models/team';
import User from '@/models/user';
import {
  type DeliveryMetricReader,
  setDeliveryMetricReaderForTests,
} from '@/pipelines/deliveryMetrics';
import { destinationRuntimeIdentity } from '@/pipelines/destinationRuntimeIdentity';

const DELIVERY_DESTINATION_ID = '40000000-0000-4000-8000-000000000009';

const deliveryPipelineDefinition = {
  schemaVersion: 1,
  version: 1,
  name: 'Fleet delivery truth',
  enabled: true,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [],
  routes: [{ from: 'otlp-in', to: 'external' }],
  destinations: [
    {
      destinationId: DELIVERY_DESTINATION_ID,
      name: 'external',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: 'managed-gateway',
    },
  ],
};

const HASH_A = 'ab'.repeat(32);
const HASH_B = 'cd'.repeat(32);
const NONCANONICAL_CURSOR = Buffer.from('ABCDEF0123456789ABCDEF01').toString(
  'base64url',
);

const createAgent = ({
  team,
  instanceUid,
  role = 'edge',
  ...overrides
}: {
  team: string;
  instanceUid: string;
  role?: 'edge' | 'gateway';
} & Partial<Omit<IAgent, 'team' | 'instanceUid' | 'role'>>) =>
  AgentModel.create({
    team,
    instanceUid,
    sequenceNum: 7,
    capabilities: 0x1802,
    role,
    labels: { environment: role },
    remoteConfigStatus: {
      status: 'APPLIED',
      lastRemoteConfigHash: HASH_A,
    },
    offeredHash: HASH_A,
    configVersion: 1,
    offeredAt: new Date(),
    health: {
      healthy: true,
      reportedAt: new Date(),
      appliedConfigHash: HASH_A,
    },
    effectiveConfigHash: HASH_B,
    lastSeen: new Date(),
    ...overrides,
  });

const createTeamSession = async (
  server: ReturnType<typeof getServer>,
  teamId: string,
  suffix: string,
) => {
  const email = `fleet-${suffix}@example.test`;
  const password = 'throwaway-test-password';
  const register = Reflect.get(User, 'register');
  if (typeof register !== 'function') {
    throw new Error('passport-local-mongoose register helper is unavailable');
  }
  await Reflect.apply(register, User, [
    new User({ email, name: `Fleet ${suffix}`, team: teamId }),
    password,
  ]);
  const agent = getAgent(server);
  await agent.post('/login/password').send({ email, password }).expect(303);
  return agent;
};

describe('agents router', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
  });

  afterEach(async () => {
    setDeliveryMetricReaderForTests();
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('returns only the authenticated team inventory with derived config truth', async () => {
    const { agent, team: teamA } = await getLoggedInAgent(server);
    const teamB = await Team.create({ name: 'Agents Route Team B' });
    const uidA = '30000000000000000000000000000003';
    const uidB = '40000000000000000000000000000004';
    const offeredAt = new Date('2026-08-27T11:59:00.000Z');
    await Promise.all([
      createAgent({
        team: teamA._id.toString(),
        instanceUid: uidA,
        offeredAt,
      }),
      createAgent({
        team: teamB._id.toString(),
        instanceUid: uidB,
        role: 'gateway',
      }),
    ]);

    const response = await agent.get('/agents').expect(200);

    expect(response.body).toEqual({
      data: [
        {
          instanceUid: uidA,
          role: 'edge',
          labels: { environment: 'edge' },
          lastSeen: expect.any(String),
          freshness: 'fresh',
          remoteConfigStatus: { status: 'APPLIED' },
          offeredHash: HASH_A,
          reportedHash: HASH_A,
          configVersion: 1,
          offeredAt: offeredAt.toISOString(),
          health: { healthy: true, reportedAt: expect.any(String) },
          healthProof: 'current',
          drift: 'in-sync',
          rollout: 'applied',
          sequenceNum: 7,
          hasComponentInventory: false,
        },
      ],
      page: { nextCursor: null },
    });
    expect(response.body.data[0]).not.toHaveProperty('effectiveConfigHash');
    expect(response.body.data[0]).not.toHaveProperty('agentDescription');
  });

  it('pages stably by _id with an opaque cursor and no overlap', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await Promise.all(
      [1, 2, 3].map(index =>
        createAgent({
          _id: new mongoose.Types.ObjectId(`00000000000000000000000${index}`),
          team: team._id.toString(),
          instanceUid: `${index}`.repeat(32),
        }),
      ),
    );

    const first = await agent.get('/agents?limit=2').expect(200);
    expect(first.body.data.map((item: any) => item.instanceUid)).toEqual([
      '1'.repeat(32),
      '2'.repeat(32),
    ]);
    expect(first.body.page.nextCursor).toEqual(expect.any(String));
    expect(first.body.page.nextCursor).not.toMatch(/^[0-9a-f]{24}$/);

    const second = await agent
      .get(`/agents?limit=2&cursor=${first.body.page.nextCursor}`)
      .expect(200);
    expect(second.body.data.map((item: any) => item.instanceUid)).toEqual([
      '3'.repeat(32),
    ]);
    expect(second.body.page.nextCursor).toBeNull();
  });

  it.each([
    '/agents?limit=0',
    '/agents?limit=101',
    '/agents?limit=1.5',
    '/agents?cursor=not-an-opaque-object-id',
    `/agents?cursor=${NONCANONICAL_CURSOR}`,
    '/agents?unexpected=true',
  ])('rejects malformed pagination input: %s', async path => {
    const { agent } = await getLoggedInAgent(server);
    await agent.get(path).expect(400);
  });

  it('keeps a Team A cursor scoped when Team B uses it', async () => {
    const { agent: teamAAgent, team: teamA } = await getLoggedInAgent(server);
    const teamB = await Team.create({ name: 'Agents Cursor Team B' });
    const teamBAgent = await createTeamSession(
      server,
      teamB._id.toString(),
      'cursor-team-b',
    );
    await Promise.all([
      createAgent({
        _id: new mongoose.Types.ObjectId('000000000000000000000010'),
        team: teamA._id.toString(),
        instanceUid: '10'.repeat(16),
      }),
      createAgent({
        _id: new mongoose.Types.ObjectId('000000000000000000000030'),
        team: teamA._id.toString(),
        instanceUid: '30'.repeat(16),
      }),
      createAgent({
        _id: new mongoose.Types.ObjectId('000000000000000000000020'),
        team: teamB._id.toString(),
        instanceUid: '20'.repeat(16),
        role: 'gateway',
      }),
    ]);

    const teamAFirst = await teamAAgent.get('/agents?limit=1').expect(200);
    const teamBPage = await teamBAgent
      .get(`/agents?cursor=${teamAFirst.body.page.nextCursor}`)
      .expect(200);

    expect(teamBPage.body.data.map((item: any) => item.instanceUid)).toEqual([
      '20'.repeat(16),
    ]);
  });

  it('summarizes durable truth without presenting stale, null, or partial state as healthy', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const otherTeam = await Team.create({ name: 'Agents Summary Team B' });
    const now = Date.now();
    await Promise.all([
      createAgent({
        team: team._id.toString(),
        instanceUid: '51'.repeat(16),
        agentDescription: {
          identifyingAttributes: [
            { key: 'service.version', stringValue: '0.167.0' },
          ],
          nonIdentifyingAttributes: [],
        },
      }),
      createAgent({
        team: team._id.toString(),
        instanceUid: '52'.repeat(16),
        role: 'gateway',
        configVersion: 2,
        remoteConfigStatus: {
          status: 'FAILED',
          lastRemoteConfigHash: HASH_B,
        },
        agentDescription: {
          identifyingAttributes: [
            { key: 'service.version', stringValue: '0.154.0' },
          ],
          nonIdentifyingAttributes: [],
        },
      }),
      createAgent({
        team: team._id.toString(),
        instanceUid: '53'.repeat(16),
        configVersion: 2,
        lastSeen: new Date(now - AGENT_STALE_AFTER_MS - 1000),
      }),
      createAgent({
        team: team._id.toString(),
        instanceUid: '54'.repeat(16),
        offeredHash: undefined,
        configVersion: undefined,
        offeredAt: undefined,
        remoteConfigStatus: undefined,
      }),
      createAgent({
        team: otherTeam._id.toString(),
        instanceUid: '55'.repeat(16),
        role: 'gateway',
      }),
    ]);

    const response = await agent.get('/agents/summary').expect(200);

    expect(response.body).toEqual({
      status: 'unknown',
      asOf: expect.any(String),
      totalAgents: 4,
      drift: { 'in-sync': 1, converging: 0, drifted: 1, unknown: 2 },
      rollout: {
        pending: 1,
        offered: 0,
        applying: 0,
        applied: 1,
        failed: 1,
        stale: 1,
      },
      remoteConfigStatuses: {
        UNSET: 0,
        APPLIED: 2,
        APPLYING: 0,
        FAILED: 1,
        unknown: 1,
      },
      freshness: { fresh: 3, stale: 1 },
      configVersions: { '1': 1, '2': 2, unknown: 1 },
      agentVersions: { '0.154.0': 1, '0.167.0': 1, unknown: 2 },
      topology: {
        status: 'configured',
        roles: { edge: 3, gateway: 1 },
      },
      continuousBacklogAge: {
        basis: 'sampled-continuously-positive-queue-run',
        status: 'unknown',
        ageSeconds: null,
        lowerBound: false,
        observedAt: null,
        window: {
          start: expect.any(String),
          end: expect.any(String),
          sampleIntervalSeconds: 15,
        },
        precisionSeconds: 15,
        reason: 'no-enabled-destinations',
      },
      deliveryTelemetry: { status: 'not-observed', unknown: true },
    });
  });

  it('reports an empty fleet as unknown, never healthy', async () => {
    const { agent } = await getLoggedInAgent(server);
    const response = await agent.get('/agents/summary').expect(200);

    expect(response.body.status).toBe('unknown');
    expect(response.body.totalAgents).toBe(0);
    expect(response.body.continuousBacklogAge).toMatchObject({
      status: 'unknown',
      ageSeconds: null,
      reason: 'no-enabled-destinations',
    });
    expect(response.body.deliveryTelemetry).toEqual({
      status: 'not-observed',
      unknown: true,
    });
  });

  it('reports the worst real backlog age in one Fleet batch without changing Phase 6 agent health', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await createAgent({
      team: team._id.toString(),
      instanceUid: '61'.repeat(16),
    });
    await agent.post('/pipelines').send(deliveryPipelineDefinition).expect(201);
    await agent
      .post('/pipelines')
      .send({ ...deliveryPipelineDefinition, name: 'Fleet delivery peer' })
      .expect(201);
    const reads: Parameters<DeliveryMetricReader['readSnapshot']>[0][] = [];
    const reader: DeliveryMetricReader = {
      readSnapshot: async query => {
        reads.push(query);
        const endMs = Date.parse(query.window.end);
        const metrics = [
          ['otelcol_exporter_sent_log_records', '', [0, 0, 0, 0]],
          ['otelcol_exporter_send_failed_log_records', '', [0, 0, 0, 0]],
          ['otelcol_exporter_enqueue_failed_log_records', '', [0, 0, 0, 0]],
          ['otelcol_exporter_in_flight_requests', 'logs', [0, 0, 0, 0]],
          ['otelcol_exporter_queue_size', '', [0, 4, 4, 4]],
          ['otelcol_exporter_queue_capacity', '', [100, 100, 100, 100]],
        ] as const;
        return {
          status: 'available',
          rows: query.pipelines.flatMap(pipeline =>
            pipeline.destinations.flatMap(destination => {
              const runtimeId = destinationRuntimeIdentity({
                role: pipeline.role,
                pipelineId: pipeline.pipelineId,
                destinationId: destination.destinationId,
                destinationKind: destination.destinationKind,
              }).runtimeId;
              return metrics.flatMap(([metricName, dataType, values]) =>
                values.map((value, index) => ({
                  runtimeId,
                  collectorInstanceId: 'collector-test',
                  metricName,
                  dataType,
                  timestamp: new Date(
                    endMs - (3 - index) * 15_000,
                  ).toISOString(),
                  value,
                })),
              );
            }),
          ),
        };
      },
    };
    setDeliveryMetricReaderForTests(reader);

    const response = await agent.get('/agents/summary').expect(200);

    expect(response.body.status).toBe('healthy');
    expect(response.body.drift).toEqual({
      'in-sync': 1,
      converging: 0,
      drifted: 0,
      unknown: 0,
    });
    expect(response.body.rollout.applied).toBe(1);
    expect(response.body.continuousBacklogAge).toMatchObject({
      status: 'measured',
      ageSeconds: 30,
      lowerBound: false,
      observedAt: expect.any(String),
      precisionSeconds: 15,
      window: {
        start: expect.any(String),
        end: expect.any(String),
        sampleIntervalSeconds: 15,
      },
    });
    expect(response.body.deliveryTelemetry).toEqual({
      status: 'complete',
      unknown: false,
    });
    expect(reads).toHaveLength(1);
    expect(reads[0].pipelines).toHaveLength(2);
  });

  it('rejects an unauthenticated inventory or summary request', async () => {
    await getAgent(server).get('/agents').expect(401);
    await getAgent(server).get('/agents/summary').expect(401);
  });
});
