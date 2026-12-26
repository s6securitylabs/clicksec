import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { claimHealthProofRequest } from '@/opamp/services/agentStore';

jest.retryTimes(0);
const hash = 'ab'.repeat(32);
const generation = 'cd'.repeat(12);

describe('durable health proof request admission', () => {
  const server = getServer();
  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
  });
  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  const setup = async () => {
    const { team } = await getLoggedInAgent(server);
    const agent = await AgentModel.create({
      team: team._id,
      instanceUid: '01'.repeat(16),
      sequenceNum: 1,
      capabilities: 0x1802,
      role: 'edge',
      lastSeen: new Date(),
      desiredConfigVersion: 2,
      desiredRolloutId: generation,
      configVersion: 2,
      offeredRolloutId: generation,
      offeredHash: hash,
      offeredAt: new Date(),
    });
    const guard = {
      enrollmentId: agent._id.toString(),
      desiredConfigVersion: 2,
      desiredRolloutId: generation,
      configVersion: 2,
      offeredRolloutId: generation,
      offeredHash: hash,
    };
    const claim = () =>
      claimHealthProofRequest(agent.instanceUid, team._id.toString(), guard);
    return { team, agent, guard, claim };
  };

  it('admits one concurrent claimant and preserves offered and health evidence', async () => {
    const { agent, claim } = await setup();
    const results = await Promise.all(Array.from({ length: 20 }, claim));
    expect(results.filter(Boolean)).toHaveLength(1);
    const stored = await AgentModel.findById(agent._id).orFail();
    expect(stored.healthProofRequest?.offeredHash).toBe(hash);
    expect(stored.healthProofRequest?.requestedAt).toBeInstanceOf(Date);
    expect(stored.offeredAt).toEqual(agent.offeredAt);
    expect(stored.lastSeen).toEqual(agent.lastSeen);
    expect(stored.health).toBeUndefined();
    expect(stored.remoteConfigStatus).toBeUndefined();
    await expect(claim()).resolves.toBe(false);
  });

  it('uses persisted cooldown after a lost response and permits retry after expiry', async () => {
    const { agent, claim } = await setup();
    // Persist the state another API process leaves before its response is lost.
    await AgentModel.updateOne(
      { _id: agent._id },
      {
        $set: { 'healthProofRequest.offeredHash': hash },
        $currentDate: { 'healthProofRequest.requestedAt': true },
      },
    );
    await expect(claim()).resolves.toBe(false);
    await AgentModel.updateOne(
      { _id: agent._id },
      {
        $set: {
          'healthProofRequest.requestedAt': new Date(Date.now() - 31_000),
        },
      },
    );
    await expect(claim()).resolves.toBe(true);
    await expect(claim()).resolves.toBe(false);
  });

  it('retains admission across an API server restart with the same database', async () => {
    const { agent, claim } = await setup();
    await expect(claim()).resolves.toBe(true);
    const persisted = (await AgentModel.findById(agent._id).orFail())
      .healthProofRequest;
    await server.stop();
    await server.start();
    await expect(claim()).resolves.toBe(false);
    expect(
      (await AgentModel.findById(agent._id).orFail()).healthProofRequest
        ?.requestedAt,
    ).toEqual(persisted?.requestedAt);
  });

  it('immediately admits a new wire hash without waiting for the prior cooldown', async () => {
    const { agent, guard, claim } = await setup();
    await expect(claim()).resolves.toBe(true);
    const nextHash = 'ee'.repeat(32);
    await AgentModel.updateOne(
      { _id: agent._id },
      { $set: { offeredHash: nextHash } },
    );
    await expect(claim()).resolves.toBe(false);
    guard.offeredHash = nextHash;
    await expect(claim()).resolves.toBe(true);
  });

  it.each([
    ['desiredConfigVersion', 3],
    ['desiredRolloutId', 'ef'.repeat(12)],
    ['configVersion', 3],
    ['offeredRolloutId', 'ef'.repeat(12)],
    ['offeredHash', 'ff'.repeat(32)],
  ])('refuses changed %s before claiming', async (field, value) => {
    const { agent, claim } = await setup();
    await AgentModel.updateOne(
      { _id: agent._id },
      { $set: { [field]: value } },
    );
    await expect(claim()).resolves.toBe(false);
    expect(
      (await AgentModel.findById(agent._id).orFail()).healthProofRequest,
    ).toBeUndefined();
  });

  it('refuses wrong tenants, malformed enrollment and replacement enrollment', async () => {
    const { team, agent, guard, claim } = await setup();
    await expect(
      claimHealthProofRequest(agent.instanceUid, 'ff'.repeat(12), guard),
    ).resolves.toBe(false);
    await expect(
      claimHealthProofRequest(agent.instanceUid, team._id.toString(), {
        ...guard,
        enrollmentId: 'invalid',
      }),
    ).resolves.toBe(false);
    await AgentModel.deleteOne({ _id: agent._id });
    const replacement = await AgentModel.create({
      ...agent.toObject(),
      _id: undefined,
    });
    await expect(claim()).resolves.toBe(false);
    expect(
      (await AgentModel.findById(replacement._id).orFail()).healthProofRequest,
    ).toBeUndefined();
  });

  it('admits legacy agents with no desired intent and refuses invented intent', async () => {
    const { team, agent, guard } = await setup();
    await AgentModel.updateOne(
      { _id: agent._id },
      {
        $unset: {
          desiredConfigVersion: 1,
          desiredRolloutId: 1,
          offeredRolloutId: 1,
        },
      },
    );
    await expect(
      claimHealthProofRequest(agent.instanceUid, team._id.toString(), guard),
    ).resolves.toBe(false);
    await expect(
      claimHealthProofRequest(agent.instanceUid, team._id.toString(), {
        enrollmentId: agent._id.toString(),
        configVersion: 2,
        offeredHash: hash,
      }),
    ).resolves.toBe(true);
  });
});
