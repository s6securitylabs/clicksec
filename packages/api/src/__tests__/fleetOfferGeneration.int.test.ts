import {
  issueEnrollmentToken,
  postHeartbeat,
  uid,
} from '@/__tests__/credentialLifecycleTestUtils';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';
import { postCapabilityHeartbeat } from '@/opamp/__tests__/capabilityInventoryTestUtils';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

const decodeOffer = (body: Buffer) => {
  const response = ServerToAgent.toObject(ServerToAgent.decode(body));
  return {
    hash: Buffer.from(response.remoteConfig.configHash).toString('hex'),
    config: Buffer.from(
      response.remoteConfig.config.configMap['config.json'].body,
    ),
  };
};

describe('fresh same-version rollout receipts', () => {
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

  it('requires a new wire receipt for each same-content rollback and preserves it after completion', async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    const instanceUid = uid('6903');
    const token = await issueEnrollmentToken(session, instanceUid, 'edge');
    const baseline = decodeOffer(
      (
        await postHeartbeat(
          server,
          instanceUid,
          token.token,
          200,
          'edge',
          0x1803,
        )
      ).body,
    );
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { service: { telemetry: { logs: { level: 'debug' } } } },
        reason: 'Candidate that has not yet been offered',
      })
      .expect(200);
    await session
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Begin candidate rollout',
      })
      .expect(201);
    let previousHash = baseline.hash;
    let previousGeneration: string | undefined;
    let sequenceNum = 2;
    const report = (hash: string) =>
      postCapabilityHeartbeat(
        server,
        team.apiKey,
        Buffer.from(
          AgentToServer.encode(
            AgentToServer.create({
              instanceUid,
              sequenceNum: sequenceNum++,
              capabilities: 0x1803,
              health: { healthy: true },
              remoteConfigStatus: {
                status: 1,
                lastRemoteConfigHash: Buffer.from(hash, 'hex'),
              },
            }),
          ).finish(),
        ),
      );
    for (let attempt = 0; attempt < 2; attempt++) {
      const rollback = await session
        .post('/fleet-config/rollbacks')
        .send({
          selector: { role: 'edge' },
          expectedVersion: 2,
          reason: 'Explicitly refresh last-known-good proof',
        })
        .expect(201);
      const generation = rollback.body.activeRollout.id;
      expect(generation).toMatch(/^[0-9a-f]{24}$/);
      expect(generation).not.toBe(previousGeneration);
      expect(rollback.body.activeRollout.toVersion).toBe(1);
      // The old receipt arrives after the rollback starts. Server arrival time
      // alone must not turn it into proof of this new operation.
      const challenge = decodeOffer((await report(previousHash)).body);
      expect(challenge.config).toEqual(baseline.config);
      expect(challenge.hash).not.toBe(previousHash);
      await session
        .get('/fleet-config/rollouts/status')
        .expect(200)
        .expect(({ body }) => {
          expect(body.completed).toBe(false);
        });
      const offered = await AgentModel.findOne({
        team: team._id,
        instanceUid: instanceUid.toString('hex'),
      }).orFail();
      expect(offered.offeredAt?.getTime()).toBeGreaterThanOrEqual(
        new Date(rollback.body.activeRollout.at).getTime(),
      );
      expect(offered.toObject()).toMatchObject({
        desiredRolloutId: generation,
        offeredRolloutId: generation,
      });
      await report(challenge.hash);
      await session
        .get('/fleet-config/rollouts/status')
        .expect(200)
        .expect(({ body }) => {
          expect(body.completed).toBe(true);
        });
      const afterCompletion = decodeOffer(
        (
          await postHeartbeat(
            server,
            instanceUid,
            team.apiKey,
            200,
            'edge',
            0x1803,
          )
        ).body,
      );
      expect(afterCompletion.hash).toBe(challenge.hash);
      previousHash = challenge.hash;
      previousGeneration = generation;
    }
  });
});
