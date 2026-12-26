import mongoose from 'mongoose';

import {
  issueEnrollmentToken,
  postHeartbeat,
  uid,
} from '@/__tests__/credentialLifecycleTestUtils';
import {
  getAgent,
  getLoggedInAgent,
  getOpampAgent,
  getServer,
} from '@/fixtures';
import { resolveFleetConfigVersion } from '@/fleet/rolloutService';
import { AgentModel, type IAgent } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import Team from '@/models/team';
import User from '@/models/user';
import { VersionHistoryModel } from '@/models/versionHistory';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);

const createAgent = ({
  team,
  instanceUid,
  role = 'edge',
  labels = { environment: 'production' },
  ...overrides
}: {
  team: string;
  instanceUid: string;
  role?: 'edge' | 'gateway';
  labels?: Record<string, string>;
} & Partial<Omit<IAgent, 'team' | 'instanceUid' | 'role' | 'labels'>>) =>
  AgentModel.create({
    team,
    instanceUid,
    sequenceNum: 1,
    capabilities: 1,
    role,
    labels,
    configVersion: 1,
    lastSeen: new Date(),
    ...overrides,
  });

const createTeamSession = async (
  server: ReturnType<typeof getServer>,
  teamId: string,
) => {
  const email = 'fleet-rollout-team-b@example.test';
  const password = 'TacoCat!2#4B';
  const register = Reflect.get(User, 'register');
  if (typeof register !== 'function') {
    throw new Error('passport-local-mongoose register helper is unavailable');
  }
  await Reflect.apply(register, User, [
    new User({
      email,
      name: 'Fleet rollout team B',
      team: teamId,
      role: 'operator',
    }),
    password,
  ]);
  const agent = getAgent(server);
  await agent.post('/login/password').send({ email, password }).expect(303);
  return agent;
};

const decodeRemoteConfig = (encoded: Buffer) => {
  const decoded = ServerToAgent.toObject(ServerToAgent.decode(encoded));
  return {
    body: JSON.parse(
      Buffer.from(
        decoded.remoteConfig.config.configMap['config.json'].body,
      ).toString(),
    ),
    hash: Buffer.from(decoded.remoteConfig.configHash).toString('hex'),
  };
};

describe('fleet rollout API', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
    await Promise.all([
      AgentModel.init(),
      FleetConfigModel.init(),
      VersionHistoryModel.init(),
    ]);
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('authenticates mutation/history and couples one content version to one immutable audit record', async () => {
    await getAgent(server).get('/fleet-config').expect(401);
    const { agent, team, user } = await getLoggedInAgent(server);

    const mutation = await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { service: { telemetry: { logs: { level: 'debug' } } } },
        reason: 'Enable reference debug telemetry',
      })
      .expect(200);

    expect(mutation.body).toMatchObject({
      team: team._id.toString(),
      version: 2,
      lastKnownGoodVersion: 1,
      content: { service: { telemetry: { logs: { level: 'debug' } } } },
    });
    const history = await agent.get('/fleet-config/history').expect(200);
    expect(history.body.data).toEqual([
      expect.objectContaining({
        version: 2,
        actor: {
          userId: user._id.toString(),
          email: user.email,
        },
        before: {},
        after: { service: { telemetry: { logs: { level: 'debug' } } } },
        reason: 'Enable reference debug telemetry',
      }),
    ]);
    expect(await VersionHistoryModel.countDocuments({ team: team._id })).toBe(
      1,
    );

    await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 2,
        content: {},
        reason: 'reject unknown input',
        unexpected: true,
      })
      .expect(400);
    expect(await VersionHistoryModel.countDocuments({ team: team._id })).toBe(
      1,
    );
  });

  it('previews exact team targets and rejects zero, unknown, stale, and overlapping starts', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { release: 'candidate' },
        reason: 'Create rollout candidate',
      })
      .expect(200);
    await Promise.all([
      createAgent({
        team: team._id.toString(),
        instanceUid: '1'.repeat(32),
      }),
      createAgent({
        team: team._id.toString(),
        instanceUid: '2'.repeat(32),
        role: 'gateway',
      }),
    ]);

    const selector = {
      role: 'edge',
      labels: { environment: 'production' },
    };
    const preview = await agent
      .post('/fleet-config/rollouts/preview')
      .send({ selector, toVersion: 2 })
      .expect(200);
    expect(preview.body).toMatchObject({
      selector,
      toVersion: 2,
      targetCount: 1,
      imageIntent: null,
      targets: [
        {
          instanceUid: '1'.repeat(32),
          labels: { environment: 'production' },
          reportedServiceVersion: null,
          configVersion: 1,
        },
      ],
      truncated: false,
    });

    await agent
      .post('/fleet-config/rollouts/preview')
      .send({ selector: { labels: { missing: 'value' } }, toVersion: 2 })
      .expect(200)
      .expect(({ body }) => expect(body.targetCount).toBe(0));
    await agent
      .post('/fleet-config/rollouts')
      .send({
        selector: { labels: { missing: 'value' } },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'No targets must not start',
      })
      .expect(400);
    await agent
      .post('/fleet-config/rollouts/preview')
      .send({ selector, toVersion: 99 })
      .expect(404);
    await agent
      .post('/fleet-config/rollouts')
      .send({
        selector,
        toVersion: 2,
        expectedVersion: 1,
        reason: 'Stale operator view',
      })
      .expect(409);

    const started = await agent
      .post('/fleet-config/rollouts')
      .send({
        selector,
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Roll candidate to edge segment',
      })
      .expect(201);
    expect(started.body.activeRollout).toEqual({
      id: expect.any(String),
      selector,
      fromVersion: 1,
      toVersion: 2,
      createdBy: expect.any(String),
      at: expect.any(String),
      members: [
        { instanceUid: '1'.repeat(32), enrollmentId: expect.any(String) },
      ],
    });
    await agent
      .post('/fleet-config/rollouts')
      .send({
        selector,
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Overlap must fail',
      })
      .expect(409);
    expect(await VersionHistoryModel.countDocuments({ team: team._id })).toBe(
      1,
    );
  });

  it('derives aggregate truth and only reconciles last-known-good after all targets apply', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { release: 'candidate' },
        reason: 'Create candidate',
      })
      .expect(200);
    const [first, second] = await Promise.all([
      createAgent({
        team: team._id.toString(),
        instanceUid: '3'.repeat(32),
      }),
      createAgent({
        team: team._id.toString(),
        instanceUid: '4'.repeat(32),
      }),
      createAgent({
        team: team._id.toString(),
        instanceUid: '5'.repeat(32),
        role: 'gateway',
        remoteConfigStatus: {
          status: 'FAILED',
          lastRemoteConfigHash: HASH_B,
        },
      }),
    ]);
    const started = await agent
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Deploy candidate',
      })
      .expect(201);

    const pending = await agent
      .get('/fleet-config/rollouts/status')
      .expect(200);
    expect(pending.body).toMatchObject({
      aggregate: 'partial',
      counts: { pending: 2, applied: 0, failed: 0, stale: 0 },
      totalTargets: 2,
      completed: false,
    });
    expect(
      await FleetConfigModel.findOne({ team: team._id }).lean(),
    ).toMatchObject({ lastKnownGoodVersion: 1, activeRollout: {} });

    await AgentModel.updateOne(
      { _id: first._id, team: team._id },
      {
        $set: {
          configVersion: 2,
          offeredHash: HASH_A,
          offeredRolloutId: started.body.activeRollout.id,
          offeredAt: new Date(),
          health: {
            healthy: true,
            reportedAt: new Date(),
            appliedConfigHash: HASH_A,
          },
          remoteConfigStatus: {
            status: 'APPLIED',
            lastRemoteConfigHash: HASH_A,
          },
        },
      },
    );
    const partial = await agent
      .get('/fleet-config/rollouts/status')
      .expect(200);
    expect(partial.body.aggregate).toBe('partial');
    expect(partial.body.counts).toMatchObject({ pending: 1, applied: 1 });

    await AgentModel.updateOne(
      { _id: second._id, team: team._id },
      {
        $set: {
          configVersion: 2,
          offeredHash: HASH_A,
          offeredRolloutId: started.body.activeRollout.id,
          offeredAt: new Date(),
          health: {
            healthy: true,
            reportedAt: new Date(),
            appliedConfigHash: HASH_A,
          },
          remoteConfigStatus: {
            status: 'APPLIED',
            lastRemoteConfigHash: HASH_A,
          },
        },
      },
    );
    // A matching APPLIED hash is not proof the Collector started. Missing,
    // stale and unhealthy reports must preserve the old LKG and active rollout.
    for (const health of [
      undefined,
      { healthy: true, reportedAt: new Date(Date.now() - 6 * 60_000) },
      {
        healthy: false,
        reportedAt: new Date(),
        unhealthySince: new Date(Date.now() - 120_000),
      },
    ]) {
      await AgentModel.updateOne(
        { _id: second._id, team: team._id },
        health == null ? { $unset: { health: 1 } } : { $set: { health } },
      );
      const blocked = await agent
        .get('/fleet-config/rollouts/status')
        .expect(200);
      expect(blocked.body.completed).toBe(false);
      expect(blocked.body.aggregate).not.toBe('healthy');
      expect(
        await FleetConfigModel.findOne({ team: team._id }).lean(),
      ).toMatchObject({ lastKnownGoodVersion: 1, activeRollout: {} });
    }
    await AgentModel.updateOne(
      { _id: second._id, team: team._id },
      {
        $set: {
          health: {
            healthy: true,
            reportedAt: new Date(),
            appliedConfigHash: HASH_A,
          },
        },
      },
    );
    const healthy = await agent
      .get('/fleet-config/rollouts/status')
      .expect(200);
    expect(healthy.body).toMatchObject({
      aggregate: 'healthy',
      counts: { applied: 2, failed: 0, stale: 0 },
      totalTargets: 2,
      completed: true,
    });
    expect(
      await FleetConfigModel.findOne({ team: team._id }).lean(),
    ).toMatchObject({ lastKnownGoodVersion: 2 });
    expect(
      await FleetConfigModel.findOne({ team: team._id }).lean(),
    ).not.toHaveProperty('activeRollout');
    expect(await VersionHistoryModel.countDocuments({ team: team._id })).toBe(
      1,
    );
  });

  it('exposes image proof and does not reconcile config-only APPLIED as upgraded', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const baselineImageIntent = {
      repository: 'clicksec/otel-collector',
      digest: `sha256:${'01'.repeat(32)}`,
      expectedServiceVersion: '0.154.0',
    };
    const imageIntent = {
      repository: 'clicksec/otel-collector',
      digest: `sha256:${'ab'.repeat(32)}`,
      expectedServiceVersion: '0.167.0',
    };
    await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { image: baselineImageIntent },
        reason: 'Establish first immutable image LKG',
      })
      .expect(200);
    const target = await createAgent({
      team: team._id.toString(),
      instanceUid: '9'.repeat(32),
      labels: { 'compose-service': 'otel-collector-edge' },
      agentDescription: {
        identifyingAttributes: [
          { key: 'service.version', stringValue: '0.154.0' },
        ],
        nonIdentifyingAttributes: [],
      },
    });

    const baselineStarted = await agent
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Establish image-bearing rollback source',
      })
      .expect(201);
    const baselineAt = new Date(baselineStarted.body.activeRollout.at);
    const baselineContact = new Date(
      Math.max(Date.now(), baselineAt.getTime() + 1),
    );
    await AgentModel.updateOne(
      { _id: target._id, team: team._id },
      {
        $set: {
          lastSeen: baselineContact,
          configVersion: 2,
          offeredHash: HASH_A,
          offeredRolloutId: baselineStarted.body.activeRollout.id,
          offeredAt: baselineContact,
          health: {
            healthy: true,
            reportedAt: baselineContact,
            appliedConfigHash: HASH_A,
          },
          remoteConfigStatus: {
            status: 'APPLIED',
            lastRemoteConfigHash: HASH_A,
          },
        },
      },
    );
    await agent
      .get('/fleet-config/rollouts/status')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ aggregate: 'healthy', completed: true });
      });

    await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 2,
        content: { image: imageIntent },
        reason: 'Create immutable image candidate',
      })
      .expect(200);
    const preview = await agent
      .post('/fleet-config/rollouts/preview')
      .send({ selector: { role: 'edge' }, toVersion: 3 })
      .expect(200);
    expect(preview.body).toMatchObject({
      imageIntent,
      targetCount: 1,
      targets: [
        {
          instanceUid: target.instanceUid,
          labels: { 'compose-service': 'otel-collector-edge' },
          reportedServiceVersion: '0.154.0',
          configVersion: 2,
        },
      ],
      truncated: false,
    });

    const started = await agent
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 3,
        expectedVersion: 3,
        reason: 'Upgrade exact reference segment',
      })
      .expect(201);
    const rolloutAt = new Date(started.body.activeRollout.at);
    const postRollout = new Date(Math.max(Date.now(), rolloutAt.getTime() + 1));
    await AgentModel.updateOne(
      { _id: target._id, team: team._id },
      {
        $set: {
          lastSeen: postRollout,
          configVersion: 3,
          offeredHash: HASH_B,
          offeredRolloutId: started.body.activeRollout.id,
          offeredAt: postRollout,
          health: {
            healthy: true,
            reportedAt: postRollout,
            appliedConfigHash: HASH_B,
          },
          remoteConfigStatus: {
            status: 'APPLIED',
            lastRemoteConfigHash: HASH_B,
          },
        },
      },
    );

    const configOnly = await agent
      .get('/fleet-config/rollouts/status')
      .expect(200);
    expect(configOnly.body).toMatchObject({
      aggregate: 'degraded',
      completed: false,
      counts: { applied: 1 },
      agents: [
        {
          instanceUid: target.instanceUid,
          status: 'applied',
          upgrade: { state: 'wrong-version', upgraded: false },
        },
      ],
    });
    expect(
      await FleetConfigModel.findOne({ team: team._id }).lean(),
    ).toMatchObject({ lastKnownGoodVersion: 2, activeRollout: {} });

    await AgentModel.updateOne(
      { _id: target._id, team: team._id },
      {
        $set: {
          'agentDescription.identifyingAttributes': [
            { key: 'service.version', stringValue: '0.167.0' },
          ],
        },
      },
    );
    const upgraded = await agent
      .get('/fleet-config/rollouts/status')
      .expect(200);
    expect(upgraded.body).toMatchObject({
      aggregate: 'healthy',
      completed: false,
      agents: [{ upgrade: { state: 'upgraded', upgraded: true } }],
    });
    expect(
      await FleetConfigModel.findOne({ team: team._id }).lean(),
    ).toMatchObject({ lastKnownGoodVersion: 2, activeRollout: {} });
  });

  it('resolves immutable historical delivery content and rolls back through the rollout route', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { release: 'candidate' },
        reason: 'Create candidate',
      })
      .expect(200);
    await createAgent({
      team: team._id.toString(),
      instanceUid: '6'.repeat(32),
      configVersion: 2,
    });

    expect(await resolveFleetConfigVersion(team._id.toString(), 1)).toEqual({});
    expect(await resolveFleetConfigVersion(team._id.toString(), 2)).toEqual({
      release: 'candidate',
    });
    await expect(
      resolveFleetConfigVersion(new mongoose.Types.ObjectId().toString(), 2),
    ).rejects.toMatchObject({ statusCode: 404 });

    await agent
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Start forward rollout before rollback',
      })
      .expect(201);

    const rollback = await agent
      .post('/fleet-config/rollbacks')
      .send({
        selector: { role: 'edge' },
        expectedVersion: 2,
        reason: 'Restore last-known-good configuration',
      })
      .expect(201);
    expect(rollback.body.activeRollout).toMatchObject({
      selector: { role: 'edge' },
      // Replacement keeps the original non-target baseline while the target
      // that already received v2 is pulled back to last-known-good v1.
      fromVersion: 1,
      toVersion: 1,
    });
    expect(await VersionHistoryModel.countDocuments({ team: team._id })).toBe(
      1,
    );
  });

  it('loads selected historical content at the OpAMP seam and records actual target/non-target offers', async () => {
    const { agent, team } = await getLoggedInAgent(server);
    const edgeUid = uid('6901');
    const gatewayUid = uid('6902');
    const [edgeEnrollment, gatewayEnrollment] = await Promise.all([
      issueEnrollmentToken(agent, edgeUid, 'edge'),
      issueEnrollmentToken(agent, gatewayUid, 'gateway'),
    ]);
    const edgeBaseline = decodeRemoteConfig(
      (await postHeartbeat(server, edgeUid, edgeEnrollment.token, 200, 'edge'))
        .body,
    );
    const gatewayBaseline = decodeRemoteConfig(
      (
        await postHeartbeat(
          server,
          gatewayUid,
          gatewayEnrollment.token,
          200,
          'gateway',
        )
      ).body,
    );
    expect(edgeBaseline.hash).toBe(gatewayBaseline.hash);

    await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { service: { telemetry: { logs: { level: 'debug' } } } },
        reason: 'Create historical debug candidate',
      })
      .expect(200);
    const candidatePending = decodeRemoteConfig(
      (await postHeartbeat(server, gatewayUid, team.apiKey, 200, 'gateway'))
        .body,
    );
    expect(candidatePending.hash).toBe(gatewayBaseline.hash);
    expect(
      await AgentModel.findOne({
        team: team._id,
        instanceUid: gatewayUid.toString('hex'),
      }).lean(),
    ).toMatchObject({ configVersion: 1 });
    await agent
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Offer candidate only to edge',
      })
      .expect(201);

    const edgeOffer = decodeRemoteConfig(
      (await postHeartbeat(server, edgeUid, team.apiKey, 200, 'edge')).body,
    );
    const gatewayOffer = decodeRemoteConfig(
      (await postHeartbeat(server, gatewayUid, team.apiKey, 200, 'gateway'))
        .body,
    );
    expect(edgeOffer.body.service.telemetry.logs.level).toBe('debug');
    expect(edgeOffer.hash).not.toBe(edgeBaseline.hash);
    expect(gatewayOffer.hash).toBe(gatewayBaseline.hash);

    const [edge, gateway] = await Promise.all([
      AgentModel.findOne({
        team: team._id,
        instanceUid: edgeUid.toString('hex'),
      }).orFail(),
      AgentModel.findOne({
        team: team._id,
        instanceUid: gatewayUid.toString('hex'),
      }).orFail(),
    ]);
    expect(edge.toObject()).toMatchObject({
      configVersion: 2,
      offeredHash: edgeOffer.hash,
    });
    expect(gateway.toObject()).toMatchObject({
      configVersion: 1,
      offeredHash: gatewayOffer.hash,
    });

    // Exercise the wire-to-Mongo health binding, including a delayed healthy
    // report for the old config after the new offer was persisted.
    for (const [index, hash] of [
      edgeBaseline.hash,
      undefined,
      edgeOffer.hash,
    ].entries()) {
      await getOpampAgent(server)
        .post('/v1/opamp')
        .set('Content-Type', 'application/x-protobuf')
        .set('Authorization', team.apiKey)
        .send(
          Buffer.from(
            AgentToServer.encode(
              AgentToServer.create({
                instanceUid: edgeUid,
                sequenceNum: index + 2,
                capabilities: 2,
                health: { healthy: true },
                ...(hash == null
                  ? {}
                  : {
                      remoteConfigStatus: {
                        status: 1,
                        lastRemoteConfigHash: Buffer.from(hash, 'hex'),
                      },
                    }),
              }),
            ).finish(),
          ),
        )
        .expect(200);
      const reported = await AgentModel.findById(edge._id).orFail();
      expect(reported.health?.healthy).toBe(true);
      expect(reported.health?.appliedConfigHash).toBe(hash);
      await agent
        .get('/fleet-config/rollouts/status')
        .expect(200)
        .expect(({ body }) => {
          expect(body.completed).toBe(hash === edgeOffer.hash);
          expect(body.aggregate === 'healthy').toBe(hash === edgeOffer.hash);
        });
    }
    // Completion must not silently promote the gateway that was excluded.
    const completedGateway = decodeRemoteConfig(
      (await postHeartbeat(server, gatewayUid, team.apiKey, 200, 'gateway'))
        .body,
    );
    expect(completedGateway.hash).toBe(gatewayBaseline.hash);
    expect(
      (await AgentModel.findById(edge._id).orFail()).toObject(),
    ).toMatchObject({
      desiredConfigVersion: 2,
    });
    // Simulate stale offered evidence independently of durable operator intent.
    // Inactive delivery must still use desired v2, not the older offered v1.
    await AgentModel.updateOne(
      { _id: edge._id },
      { $set: { configVersion: 1, offeredHash: edgeBaseline.hash } },
    );
    const retainedEdge = decodeRemoteConfig(
      (await postHeartbeat(server, edgeUid, team.apiKey, 200, 'edge')).body,
    );
    expect(retainedEdge.hash).toBe(edgeOffer.hash);
    await agent
      .put('/fleet-config')
      .send({
        expectedVersion: 2,
        content: { service: { telemetry: { logs: { level: 'warn' } } } },
        reason: 'Next selected candidate',
      })
      .expect(200);
    await agent
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 3,
        expectedVersion: 3,
        reason: 'Keep the excluded gateway at its original version',
      })
      .expect(201);
    const nextGateway = decodeRemoteConfig(
      (await postHeartbeat(server, gatewayUid, team.apiKey, 200, 'gateway'))
        .body,
    );
    expect(nextGateway.hash).toBe(gatewayBaseline.hash);
  });

  it('keeps target counts, history, and operational updates team-scoped', async () => {
    const { agent: teamAAgent, team: teamA } = await getLoggedInAgent(server);
    const teamB = await Team.create({ name: 'Fleet rollout team B' });
    const teamBAgent = await createTeamSession(server, teamB._id.toString());
    await Promise.all([
      teamAAgent
        .put('/fleet-config')
        .send({
          expectedVersion: 1,
          content: { tenant: 'A' },
          reason: 'Team A version',
        })
        .expect(200),
      teamBAgent
        .put('/fleet-config')
        .send({
          expectedVersion: 1,
          content: { tenant: 'B' },
          reason: 'Team B version',
        })
        .expect(200),
    ]);
    await Promise.all([
      createAgent({
        team: teamA._id.toString(),
        instanceUid: '7'.repeat(32),
      }),
      createAgent({
        team: teamB._id.toString(),
        instanceUid: '8'.repeat(32),
      }),
    ]);

    const preview = await teamAAgent
      .post('/fleet-config/rollouts/preview')
      .send({ selector: { role: 'edge' }, toVersion: 2 })
      .expect(200);
    expect(preview.body.targetCount).toBe(1);
    const history = await teamAAgent.get('/fleet-config/history').expect(200);
    expect(history.body.data).toHaveLength(1);
    expect(history.body.data[0].after).toEqual({ tenant: 'A' });
    expect(history.body.data[0].team).toBe(teamA._id.toString());

    await teamAAgent
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Team A rollout',
      })
      .expect(201);
    expect(
      await FleetConfigModel.findOne({ team: teamB._id }).lean(),
    ).not.toHaveProperty('activeRollout');
  });
});
