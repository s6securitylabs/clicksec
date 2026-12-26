import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { setOfferedConfig } from '@/opamp/services/agentStore';

const hash = 'aa'.repeat(32);
const offeredAt = new Date('2026-09-27T10:00:00Z');

describe('enrollment and assignment offer fences', () => {
  const server = getServer();
  beforeAll(async () => {
    await server.start();
    await AgentModel.init();
  });
  afterEach(async () => {
    await server.clearDBs();
  });
  afterAll(async () => server.stop());

  const setup = async () => {
    const { team } = await getLoggedInAgent(server);
    const agent = await AgentModel.create({
      team: team._id,
      instanceUid: '01'.repeat(16),
      sequenceNum: 1,
      capabilities: 0x803,
      role: 'edge',
      lastSeen: new Date(),
      desiredConfigVersion: 1,
      configVersion: 1,
      offeredHash: hash,
      offeredAt,
    });
    const guard = {
      enrollmentId: agent._id.toString(),
      desiredConfigVersion: 1,
      offeredHash: hash,
      configVersion: 1,
    };
    const offer = {
      offeredHash: 'bb'.repeat(32),
      configVersion: 1,
      offeredAt: new Date(),
    };
    const deliver = () =>
      Reflect.apply(setOfferedConfig, undefined, [
        agent.instanceUid,
        team._id.toString(),
        offer,
        guard,
      ]);
    return { team, agent, guard, offer, deliver };
  };

  it.each([hash, 'bb'.repeat(32)])(
    'rejects stale work even when its hash is unchanged (%s)',
    async offeredHash => {
      const { agent, offer, deliver } = await setup();
      offer.offeredHash = offeredHash;
      await AgentModel.updateOne(
        { _id: agent._id },
        { $set: { desiredConfigVersion: 2 } },
      );
      await expect(deliver()).rejects.toMatchObject({
        name: 'AgentOfferSupersededError',
      });
      expect(await AgentModel.findById(agent._id).lean()).toMatchObject({
        desiredConfigVersion: 2,
        configVersion: 1,
        offeredHash: hash,
        offeredAt,
      });
    },
  );

  it('refuses same-version assignment ABA after a new rollout starts', async () => {
    const { agent, deliver } = await setup();
    await AgentModel.updateOne(
      { _id: agent._id },
      { $set: { desiredRolloutId: 'dd'.repeat(12) } },
    );
    await expect(deliver()).rejects.toMatchObject({
      name: 'AgentOfferSupersededError',
    });
    expect((await AgentModel.findById(agent._id).orFail()).offeredHash).toBe(
      hash,
    );
  });

  it('rejects a malformed enrollment guard without changing offered evidence', async () => {
    const { agent, team, offer, guard } = await setup();
    await expect(
      setOfferedConfig(agent.instanceUid, team._id.toString(), offer, {
        ...guard,
        enrollmentId: 'invalid',
      }),
    ).rejects.toMatchObject({ name: 'AgentOfferSupersededError' });
    expect((await AgentModel.findById(agent._id).orFail()).offeredHash).toBe(
      hash,
    );
  });

  it('refuses a same-UID replacement enrollment', async () => {
    const { agent, team, deliver } = await setup();
    await AgentModel.deleteOne({ _id: agent._id });
    const replacement = await AgentModel.create({
      team: team._id,
      instanceUid: agent.instanceUid,
      sequenceNum: 1,
      capabilities: 0x803,
      role: 'edge',
      lastSeen: new Date(),
      desiredConfigVersion: 1,
    });
    await expect(deliver()).rejects.toMatchObject({
      name: 'AgentOfferSupersededError',
    });
    expect(
      (await AgentModel.findById(replacement._id).orFail()).offeredHash,
    ).toBeUndefined();
  });

  it('keeps unchanged offeredAt while accepting changed config for the current assignment', async () => {
    const { agent, team, offer, guard, deliver } = await setup();
    await expect(
      Reflect.apply(setOfferedConfig, undefined, [
        agent.instanceUid,
        team._id.toString(),
        { ...offer, offeredHash: hash },
        guard,
      ]),
    ).resolves.toBe(false);
    expect((await AgentModel.findById(agent._id).orFail()).offeredAt).toEqual(
      offeredAt,
    );
    await expect(deliver()).resolves.toBe(true);
    expect(await AgentModel.findById(agent._id).lean()).toMatchObject(offer);
  });
  it('rejects a missing enrollment guard or an offer inconsistent with desired intent', async () => {
    const { team, agent, offer, guard } = await setup();
    await expect(
      Reflect.apply(setOfferedConfig, undefined, [
        agent.instanceUid,
        team._id.toString(),
        offer,
      ]),
    ).rejects.toMatchObject({ name: 'AgentOfferSupersededError' });
    await expect(
      Reflect.apply(setOfferedConfig, undefined, [
        agent.instanceUid,
        team._id.toString(),
        { ...offer, configVersion: 2 },
        guard,
      ]),
    ).rejects.toMatchObject({ name: 'AgentOfferSupersededError' });
    expect(await AgentModel.findById(agent._id).lean()).toMatchObject({
      offeredHash: hash,
      offeredAt,
      configVersion: 1,
    });
  });
  it('rejects an older compile after another offer wins within the same assignment', async () => {
    const { team, agent, offer, guard } = await setup();
    const observed = { ...guard, offeredHash: hash, configVersion: 1 };
    const newerHash = 'cc'.repeat(32);
    await AgentModel.updateOne(
      { _id: agent._id },
      { $set: { offeredHash: newerHash } },
    );
    await expect(
      Reflect.apply(setOfferedConfig, undefined, [
        agent.instanceUid,
        team._id.toString(),
        offer,
        observed,
      ]),
    ).rejects.toMatchObject({ name: 'AgentOfferSupersededError' });
    expect((await AgentModel.findById(agent._id).orFail()).offeredHash).toBe(
      newerHash,
    );
  });
});
