import { getLoggedInAgent, getServer } from '@/fixtures';
import { getRolloutDeliveryVersion } from '@/fleet/rolloutService';
import { AgentModel } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';

const hash = 'aa'.repeat(32);
const selector = { role: 'edge' };
const createAgent = (team: string, instanceUid: string) =>
  AgentModel.create({
    team,
    instanceUid,
    sequenceNum: 1,
    capabilities: 0x803,
    role: 'edge',
    configVersion: 1,
    lastSeen: new Date(),
  });

describe('persisted fleet enrollment cohort', () => {
  const server = getServer();
  beforeAll(async () => {
    await server.start();
    await Promise.all([
      AgentModel.init(),
      FleetConfigModel.init(),
      VersionHistoryModel.init(),
    ]);
  });
  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  it('retains relabeled, missing and replaced members through status and rollback', async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    const [first, second] = await Promise.all([
      createAgent(team._id.toString(), '01'.repeat(16)),
      createAgent(team._id.toString(), '02'.repeat(16)),
    ]);
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { release: 'candidate' },
        reason: 'Create membership candidate',
      })
      .expect(200);
    const started = await session
      .post('/fleet-config/rollouts')
      .send({
        selector,
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Freeze enrolled cohort',
      })
      .expect(201);
    const members = started.body.activeRollout.members;
    expect(members).toHaveLength(2);
    expect(members).toEqual(
      expect.arrayContaining([
        { instanceUid: first.instanceUid, enrollmentId: first._id.toString() },
        {
          instanceUid: second.instanceUid,
          enrollmentId: second._id.toString(),
        },
      ]),
    );
    await AgentModel.updateOne(
      { _id: first._id },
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
    await AgentModel.updateOne(
      { _id: second._id },
      { $set: { role: 'gateway' } },
    );
    await session
      .get('/fleet-config/rollouts/status')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          totalTargets: 2,
          aggregate: 'partial',
          completed: false,
        });
      });
    await AgentModel.deleteOne({ _id: second._id, team: team._id });
    const replacement = await createAgent(
      team._id.toString(),
      second.instanceUid,
    );
    const fleet = await FleetConfigModel.findOne({ team: team._id }).orFail();
    expect(
      getRolloutDeliveryVersion(
        replacement,
        fleet.activeRollout!,
        fleet.lastKnownGoodVersion,
      ),
    ).toBe(1);
    await session
      .get('/fleet-config/rollouts/status')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          totalTargets: 2,
          aggregate: 'degraded',
          completed: false,
          counts: { applied: 1, stale: 1 },
        });
      });
    expect(
      (await FleetConfigModel.findOne({ team: team._id }).orFail())
        .lastKnownGoodVersion,
    ).toBe(1);
    await session
      .post('/fleet-config/rollbacks')
      .send({
        selector: { role: 'gateway' },
        expectedVersion: 2,
        reason: 'Must not shrink the cohort',
      })
      .expect(409);
    const rollback = await session
      .post('/fleet-config/rollbacks')
      .send({
        selector,
        expectedVersion: 2,
        reason: 'Restore the original enrolled cohort',
      })
      .expect(201);
    expect(rollback.body.activeRollout.members).toEqual(members);
    await session
      .get('/fleet-config/rollouts/status')
      .expect(200)
      .expect(({ body }) => {
        expect(body.completed).toBe(false);
        expect(body.totalTargets).toBe(2);
        expect(body.counts.stale).toBe(1);
      });
  });

  it('holds a legacy rollout until an explicit rollback creates a known cohort', async () => {
    const { agent: session, team, user } = await getLoggedInAgent(server);
    const target = await createAgent(team._id.toString(), '03'.repeat(16));
    await session.get('/fleet-config').expect(200);
    await FleetConfigModel.updateOne(
      { team: team._id },
      {
        $set: {
          activeRollout: {
            selector,
            fromVersion: 1,
            toVersion: 1,
            at: new Date(),
            createdBy: user._id,
          },
        },
      },
    );
    await session
      .get('/fleet-config/rollouts/status')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          aggregate: 'degraded',
          completed: false,
          blockedReason: 'membership-not-frozen',
        });
      });
    const rollback = await session
      .post('/fleet-config/rollbacks')
      .send({
        selector,
        expectedVersion: 1,
        reason: 'Explicitly begin recovery for currently enrolled agents',
      })
      .expect(201);
    expect(rollback.body.activeRollout.members).toEqual([
      { instanceUid: target.instanceUid, enrollmentId: target._id.toString() },
    ]);
    expect(rollback.body.lastKnownGoodVersion).toBe(1);
  });
});
