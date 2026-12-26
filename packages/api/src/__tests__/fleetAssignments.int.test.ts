import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';

describe('durable fleet assignments', () => {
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
    jest.restoreAllMocks();
    await server.clearDBs();
  });
  afterAll(async () => server.stop());

  const setup = async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    const agents = await AgentModel.create(
      ['01', '02'].map((suffix, index) => ({
        team: team._id,
        instanceUid: suffix.repeat(16),
        sequenceNum: 1,
        capabilities: 0x803,
        role: 'edge',
        labels: { cohort: String(index) },
        configVersion: 1,
        lastSeen: new Date(),
      })),
    );
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { release: 'candidate' },
        reason: 'Assignment candidate',
      })
      .expect(200);
    const start = (cohort: number) =>
      session.post('/fleet-config/rollouts').send({
        selector: { role: 'edge', labels: { cohort: String(cohort) } },
        expectedVersion: 2,
        toVersion: 2,
        reason: 'Assign only this cohort',
      });
    return { session, team, agents, start };
  };

  it('assigns only the winning cohort when starts compete', async () => {
    const { team, agents, start } = await setup();
    const responses = await Promise.all([start(0), start(1)]);
    expect(responses.map(response => response.status).sort()).toEqual([
      201, 409,
    ]);
    const winner = responses.findIndex(response => response.status === 201);
    const [first, second] = agents;
    const winningAgent = winner === 0 ? first : second;
    const losingAgent = winner === 0 ? second : first;
    expect(
      (await AgentModel.findById(winningAgent._id).orFail()).toObject(),
    ).toMatchObject({
      desiredConfigVersion: 2,
      configVersion: 1,
    });
    const loser = await AgentModel.findById(losingAgent._id).orFail().lean();
    expect(Reflect.get(loser, 'desiredConfigVersion')).toBeUndefined();
    expect(loser.configVersion).toBe(1);
    const fleet = await FleetConfigModel.findOne({ team: team._id }).orFail();
    expect(fleet.activeRollout?.members).toHaveLength(1);
    expect(fleet.activeRollout?.members?.[0].enrollmentId).toBe(
      winningAgent._id.toString(),
    );
  });

  it('rolls back fleet state and assignments on an assignment write failure, then retries', async () => {
    const { team, agents, start } = await setup();
    jest
      .spyOn(AgentModel, 'bulkWrite')
      .mockRejectedValueOnce(new Error('Simulated assignment write failure'));
    await start(0).expect(500);
    const fleet = await FleetConfigModel.findOne({ team: team._id }).orFail();
    expect(fleet.activeRollout).toBeUndefined();
    expect(fleet.lastKnownGoodVersion).toBe(1);
    expect(
      Reflect.get(
        (await AgentModel.findById(agents[0]._id).orFail()).toObject(),
        'desiredConfigVersion',
      ),
    ).toBeUndefined();
    jest.restoreAllMocks();
    await start(0).expect(201);
    expect(
      (await AgentModel.findById(agents[0]._id).orFail()).toObject(),
    ).toMatchObject({ desiredConfigVersion: 2 });
  });
  it('can explicitly advance a second cohort to the already accepted global version', async () => {
    const { session, team, agents, start } = await setup();
    const started = await start(0).expect(201);
    const hash = 'ab'.repeat(32);
    await AgentModel.updateOne(
      { _id: agents[0]._id },
      {
        $set: {
          configVersion: 2,
          offeredHash: hash,
          offeredRolloutId: started.body.activeRollout.id,
          offeredAt: new Date(),
          health: {
            healthy: true,
            reportedAt: new Date(),
            appliedConfigHash: hash,
          },
          remoteConfigStatus: { status: 'APPLIED', lastRemoteConfigHash: hash },
        },
      },
    );
    await session
      .get('/fleet-config/rollouts/status')
      .expect(200)
      .expect(({ body }) => {
        expect(body.completed).toBe(true);
      });
    expect(
      (await FleetConfigModel.findOne({ team: team._id }).orFail())
        .lastKnownGoodVersion,
    ).toBe(2);
    // Cohort 0 is already assigned v2; a repeated ordinary rollout is a no-op.
    await start(0).expect(400);
    // Cohort 1 is still on v1 despite global LKG2 and must remain targetable.
    await start(1).expect(201);
    expect(
      (await AgentModel.findById(agents[1]._id).orFail()).toObject(),
    ).toMatchObject({ desiredConfigVersion: 2, configVersion: 1 });
  });
  it('requires every member when rollback snapshots a fresh cohort', async () => {
    const { session, team, agents } = await setup();
    const actualBulkWrite = AgentModel.bulkWrite;
    jest
      .spyOn(AgentModel, 'bulkWrite')
      .mockImplementationOnce((writes, options) =>
        actualBulkWrite.call(AgentModel, writes.slice(0, 1), options),
      );
    const request = () =>
      session.post('/fleet-config/rollbacks').send({
        selector: { role: 'edge' },
        expectedVersion: 2,
        reason: 'Recover a fresh cohort to LKG',
      });
    await request().expect(409);
    expect(
      (await FleetConfigModel.findOne({ team: team._id }).orFail())
        .activeRollout,
    ).toBeUndefined();
    for (const target of agents) {
      expect(
        (await AgentModel.findById(target._id).orFail()).desiredConfigVersion,
      ).toBeUndefined();
    }
    jest.restoreAllMocks();
    await request().expect(201);
    for (const target of agents) {
      expect(
        (await AgentModel.findById(target._id).orFail()).desiredConfigVersion,
      ).toBe(1);
    }
  });
});
