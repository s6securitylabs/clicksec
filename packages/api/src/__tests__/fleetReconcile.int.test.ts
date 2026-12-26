import { getLoggedInAgent, getServer } from '@/fixtures';
import * as reconciliation from '@/fleet/rolloutReconciliation';
import { AgentModel } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';

const hash = 'aa'.repeat(32);

describe('fleet reconciliation concurrency', () => {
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

  it.each([
    'deleted',
    'assignment-replaced',
    'rollout-replaced',
    'unhealthy',
    'commit-failed',
    'expired',
    'expired-after-write',
  ])('does not promote stale evidence or partial writes (%s)', async change => {
    const { agent: session, team } = await getLoggedInAgent(server);
    const peer = await AgentModel.create({
      team: team._id,
      instanceUid: '02'.repeat(16),
      sequenceNum: 1,
      capabilities: 0x803,
      role: 'edge',
      lastSeen: new Date(),
      configVersion: 1,
    });
    const target = await AgentModel.create({
      team: team._id,
      instanceUid: '01'.repeat(16),
      sequenceNum: 1,
      capabilities: 0x803,
      role: 'edge',
      lastSeen: new Date(),
      configVersion: 1,
    });
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { release: 'candidate' },
        reason: 'Concurrency candidate',
      })
      .expect(200);
    const started = await session
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Require atomic health proof',
      })
      .expect(201);
    await AgentModel.updateMany(
      { team: team._id },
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
          remoteConfigStatus: {
            status: 'APPLIED',
            lastRemoteConfigHash: hash,
          },
        },
      },
    );

    // Real Mongo read and competing write, scheduled deterministically in the
    // read-to-reconcile window. The returned snapshot is already obsolete.
    const snapshot = AgentModel.find({ team: team._id });
    snapshot.transform(async rows => {
      if (change === 'assignment-replaced')
        await AgentModel.updateOne(
          { _id: target._id },
          { $set: { desiredRolloutId: 'dd'.repeat(12) } },
        );
      else if (change === 'rollout-replaced')
        await FleetConfigModel.updateOne(
          { team: team._id },
          { $set: { 'activeRollout.id': 'dd'.repeat(12) } },
        );
      else if (change === 'deleted')
        await AgentModel.deleteOne({ _id: target._id });
      else if (change === 'unhealthy')
        await AgentModel.updateOne(
          { _id: target._id },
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
      return rows;
    });
    jest.spyOn(AgentModel, 'find').mockReturnValueOnce(snapshot);
    if (change === 'commit-failed') {
      jest
        .spyOn(FleetConfigModel, 'updateOne')
        .mockRejectedValueOnce(
          new Error('Simulated reconciliation write failure'),
        );
    }
    let clockReads = 0;
    if (change.startsWith('expired')) {
      const actualReconcile = reconciliation.reconcileHealthyRollout;
      jest
        .spyOn(reconciliation, 'reconcileHealthyRollout')
        .mockImplementation((...args) =>
          Reflect.apply(actualReconcile, undefined, [
            ...args,
            () =>
              new Date(
                Date.now() +
                  (clockReads++ < (change === 'expired-after-write' ? 2 : 1)
                    ? 0
                    : 6 * 60_000),
              ),
          ]),
        );
    }
    const status = await session
      .get('/fleet-config/rollouts/status')
      .expect(change === 'commit-failed' ? 500 : 200);
    if (change !== 'commit-failed') {
      expect(status.body.completed).toBe(false);
      expect(status.body.aggregate).not.toBe('healthy');
    }
    if (change.startsWith('expired'))
      expect(clockReads).toBeGreaterThanOrEqual(2);
    const fleet = await FleetConfigModel.findOne({ team: team._id }).orFail();
    expect(fleet.lastKnownGoodVersion).toBe(1);
    expect(fleet.activeRollout).toBeDefined();
    // The first member was fenced before the second changed, or before the
    // fleet write failed. Aborting must undo that internal version write too.
    expect(await AgentModel.findById(peer._id).lean()).toMatchObject({
      __v: 0,
    });
    if (change === 'commit-failed') {
      jest.restoreAllMocks();
      const before = await AgentModel.findById(target._id).orFail().lean();
      await session
        .get('/fleet-config/rollouts/status')
        .expect(200)
        .expect(({ body }) => {
          expect(body.completed).toBe(true);
        });
      expect(await AgentModel.findById(peer._id).lean()).toMatchObject({
        __v: 1,
      });
      expect(await AgentModel.findById(target._id).lean()).toMatchObject({
        __v: 1,
        updatedAt: before.updatedAt,
      });
      const completed = await FleetConfigModel.findById(fleet._id).orFail();
      expect(completed.lastKnownGoodVersion).toBe(2);
      expect(completed.activeRollout).toBeUndefined();
    }
  });
});
