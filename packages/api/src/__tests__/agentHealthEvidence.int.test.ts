import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';

jest.retryTimes(0);
const hash = 'ab'.repeat(32);
const generation = 'cd'.repeat(12);

describe('fleet operator health evidence', () => {
  const server = getServer();
  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
  });
  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());
  const setup = async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    const offeredAt = new Date(Date.now() - 60_000);
    const agent = await AgentModel.create({
      team: team._id,
      instanceUid: '12'.repeat(16),
      role: 'edge',
      sequenceNum: 1,
      capabilities: 0x1802,
      lastSeen: new Date(),
      offeredAt,
      configVersion: 1,
      desiredConfigVersion: 1,
      desiredRolloutId: generation,
      offeredRolloutId: generation,
      offeredHash: hash,
      remoteConfigStatus: { status: 'APPLIED', lastRemoteConfigHash: hash },
      health: {
        healthy: true,
        reportedAt: new Date(),
        appliedConfigHash: hash,
      },
    });
    return { session, team, agent };
  };

  it.each([
    ['absent', 'missing'],
    ['unsupported', 'unsupported'],
    ['unbound', 'unbound'],
    ['expired', 'expired'],
    ['unhealthy', 'unhealthy'],
    ['intent', 'current'],
    ['generation', 'current'],
  ])(
    'does not report a healthy fleet from APPLIED alone (%s)',
    async (condition, proof) => {
      const { session, agent } = await setup();
      if (condition === 'absent')
        await AgentModel.updateOne(
          { _id: agent._id },
          { $unset: { health: 1 } },
        );
      if (condition === 'unsupported')
        await AgentModel.updateOne(
          { _id: agent._id },
          { $unset: { health: 1 }, $set: { capabilities: 2 } },
        );
      if (condition === 'unbound')
        await AgentModel.updateOne(
          { _id: agent._id },
          { $unset: { 'health.appliedConfigHash': 1 } },
        );
      if (condition === 'expired')
        await AgentModel.updateOne(
          { _id: agent._id },
          { $set: { 'health.reportedAt': new Date(Date.now() - 360_000) } },
        );
      if (condition === 'unhealthy')
        await AgentModel.updateOne(
          { _id: agent._id },
          {
            $set: {
              health: {
                healthy: false,
                reportedAt: new Date(),
                unhealthySince: new Date(),
              },
            },
          },
        );
      if (condition === 'intent')
        await AgentModel.updateOne(
          { _id: agent._id },
          { $set: { desiredConfigVersion: 2 } },
        );
      if (condition === 'generation')
        await AgentModel.updateOne(
          { _id: agent._id },
          { $set: { desiredRolloutId: 'ef'.repeat(12) } },
        );
      const list = await session.get('/agents').expect(200);
      expect(list.body.data[0].healthProof).toBe(proof);
      expect(list.body.data[0].rollout).not.toBe('applied');
      expect(list.body.data[0].drift).not.toBe('in-sync');
      const summary = await session.get('/agents/summary').expect(200);
      expect(summary.body.status).not.toBe('healthy');
      expect(summary.body.rollout.applied).toBe(0);
    },
  );

  it('retains an observed failure while a corrective assignment awaits delivery', async () => {
    const { session, agent } = await setup();
    await AgentModel.updateOne(
      { _id: agent._id },
      {
        $set: {
          desiredConfigVersion: 2,
          'remoteConfigStatus.status': 'FAILED',
          health: {
            healthy: false,
            reportedAt: new Date(),
            unhealthySince: new Date(),
          },
        },
      },
    );
    const list = await session.get('/agents').expect(200);
    expect(list.body.data[0]).toMatchObject({
      rollout: 'failed',
      drift: 'drifted',
      healthProof: 'unhealthy',
    });
    const summary = await session.get('/agents/summary').expect(200);
    expect(summary.body.rollout.failed).toBe(1);
    expect(summary.body.status).not.toBe('healthy');
  });

  it('exposes bounded receipt-bound health and distinct desired/offered evidence', async () => {
    const { session } = await setup();
    const list = await session.get('/agents').expect(200);
    expect(list.body.data[0]).toMatchObject({
      desiredConfigVersion: 1,
      configVersion: 1,
      offeredHash: hash,
      reportedHash: hash,
      health: { healthy: true, reportedAt: expect.any(String) },
      healthProof: 'current',
      rollout: 'applied',
      drift: 'in-sync',
    });
    const summary = await session.get('/agents/summary').expect(200);
    expect(summary.body.status).toBe('healthy');
  });
});
