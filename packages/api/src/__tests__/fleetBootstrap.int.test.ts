import { createHash } from 'node:crypto';

import {
  issueEnrollmentToken,
  postHeartbeat,
  uid,
} from '@/__tests__/credentialLifecycleTestUtils';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';
import { ServerToAgent } from '@/opamp/utils/protobuf';

jest.retryTimes(0);
const configDigest = (body: Buffer) => {
  const response = ServerToAgent.toObject(ServerToAgent.decode(body));
  return createHash('sha256')
    .update(
      Buffer.from(response.remoteConfig.config.configMap['config.json'].body),
    )
    .digest('hex');
};

describe('new enrollment during a downgrade', () => {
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

  it('bootstraps an excluded new enrollment from LKG, never the unproven from-version', async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    const targetUid = uid('9101');
    const targetToken = await issueEnrollmentToken(session, targetUid, 'edge');
    const baseline = configDigest(
      (
        await postHeartbeat(
          server,
          targetUid,
          targetToken.token,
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
        reason: 'Unproven candidate must not become a bootstrap default',
      })
      .expect(200);
    const rollback = await session
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 1,
        expectedVersion: 2,
        reason: 'Explicitly deliver the known-good historical version',
      })
      .expect(201);
    expect(rollback.body.activeRollout).toMatchObject({
      fromVersion: 2,
      toVersion: 1,
    });
    const outsiderUid = uid('9102');
    const outsiderToken = await issueEnrollmentToken(
      session,
      outsiderUid,
      'edge',
    );
    const response = await postHeartbeat(
      server,
      outsiderUid,
      outsiderToken.token,
      200,
      'edge',
      0x1803,
    );
    const outsider = await AgentModel.findOne({
      team: team._id,
      instanceUid: outsiderUid.toString('hex'),
    }).orFail();
    expect(outsider.configVersion).toBe(1);
    expect(configDigest(response.body)).toEqual(baseline);
    expect(outsider.desiredRolloutId).toBeUndefined();
    const fleet = await FleetConfigModel.findOne({ team: team._id }).orFail();
    expect(
      fleet.activeRollout?.members?.map(member => member.instanceUid),
    ).toEqual([targetUid.toString('hex')]);
    expect(fleet.lastKnownGoodVersion).toBe(1);
  });
});
