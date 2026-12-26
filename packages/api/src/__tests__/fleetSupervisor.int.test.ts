import { randomUUID } from 'node:crypto';

import { issueEnrollmentToken } from '@/__tests__/credentialLifecycleTestUtils';
import {
  docker,
  runtimeConfigEvidence,
  supervisorHarness,
} from '@/__tests__/fleetSupervisorRuntimeHarness';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel, type IAgent } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';

// Runtime retries must preserve the original error and never reuse an enrolled fixture.
jest.retryTimes(0);

const runtime = process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE
  ? describe
  : describe.skip;
const waitFor = async (
  team: string,
  instanceUid: string,
  predicate: (agent: IAgent) => boolean,
) => {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const agent = await AgentModel.findOne({ team, instanceUid });
    if (agent != null && predicate(agent)) return agent;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const last = await AgentModel.findOne({ team, instanceUid });
  throw new Error(
    'Pinned supervisor proof timed out: ' +
      JSON.stringify(
        last == null
          ? { missing: true }
          : {
              version: last.configVersion,
              offeredHash: last.offeredHash,
              offeredAt: last.offeredAt,
              lastSeen: last.lastSeen,
              health: last.health,
              remoteStatus: last.remoteConfigStatus?.status,
              reportedHash: last.remoteConfigStatus?.lastRemoteConfigHash,
              desiredRolloutId: last.desiredRolloutId,
              offeredRolloutId: last.offeredRolloutId,
            },
      ),
  );
};
const healthy = (agent: IAgent) =>
  agent.offeredHash != null &&
  agent.remoteConfigStatus?.status === 'APPLIED' &&
  agent.remoteConfigStatus.lastRemoteConfigHash === agent.offeredHash &&
  agent.health?.healthy === true &&
  agent.health.appliedConfigHash === agent.offeredHash &&
  agent.offeredAt != null &&
  agent.health.reportedAt >= agent.offeredAt;

runtime('pinned supervisor fleet operations', () => {
  const server = getServer();
  let harness: Awaited<ReturnType<typeof supervisorHarness>>;
  beforeAll(async () => {
    harness = await supervisorHarness();
    await server.start();
    await Promise.all([
      AgentModel.init(),
      FleetConfigModel.init(),
      VersionHistoryModel.init(),
    ]);
  });
  afterAll(async () => {
    try {
      await harness?.close();
    } finally {
      await server.clearDBs();
      await server.stop();
    }
  });

  it('converges only the selected supervisor and requires new same-content rollback receipts across restart', async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    harness.protect(team.apiKey);
    await expect(harness.writeEvidence('../escape.json', {})).rejects.toThrow(
      'Invalid runtime evidence leaf name',
    );
    await expect(
      harness.writeEvidence('identity.json', {}),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    const address = server.getOpampHttpServer().address();
    if (address == null || typeof address === 'string')
      throw new Error('Missing fixture OpAMP port');
    const firstId = randomUUID();
    const peerId = randomUUID();
    const firstUid = firstId.replaceAll('-', '');
    const peerUid = peerId.replaceAll('-', '');
    const firstToken = await issueEnrollmentToken(
      session,
      Buffer.from(firstUid, 'hex'),
      'edge',
    );
    const peerToken = await issueEnrollmentToken(
      session,
      Buffer.from(peerUid, 'hex'),
      'edge',
    );
    const target = await harness.start(address.port, firstToken.token, firstId);
    await harness.start(address.port, peerToken.token, peerId);
    const baseline = await waitFor(team._id.toString(), firstUid, healthy);
    const peerBaseline = await waitFor(team._id.toString(), peerUid, healthy);
    const selector = { labels: { 'compose-service': target.name } };
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { service: { telemetry: { logs: { level: 'debug' } } } },
        reason: 'Pinned supervisor candidate',
      })
      .expect(200);
    const started = await session
      .post('/fleet-config/rollouts')
      .send({
        selector,
        expectedVersion: 2,
        toVersion: 2,
        reason: 'Target one pinned supervisor',
      })
      .expect(201);
    const candidate = await waitFor(
      team._id.toString(),
      firstUid,
      agent =>
        healthy(agent) &&
        agent.configVersion === 2 &&
        agent.offeredRolloutId === started.body.activeRollout.id,
    );
    expect(candidate.offeredHash).not.toBe(baseline.offeredHash);
    const records: unknown[] = [];
    let previousHash = candidate.offeredHash;
    let restoredEffective: string | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const rolled = await session
        .post('/fleet-config/rollbacks')
        .send({
          selector,
          expectedVersion: 2,
          reason: 'Refresh known-good runtime proof',
        })
        .expect(201);
      expect(rolled.body.activeRollout.toVersion).toBe(1);
      const restored = await waitFor(
        team._id.toString(),
        firstUid,
        agent =>
          healthy(agent) &&
          agent.configVersion === 1 &&
          agent.offeredRolloutId === rolled.body.activeRollout.id,
      );
      expect(restored.offeredHash).not.toBe(previousHash);
      if (restoredEffective != null)
        expect(restored.effectiveConfigHash).toBe(restoredEffective);
      restoredEffective = restored.effectiveConfigHash;
      await session
        .get('/fleet-config/rollouts/status')
        .expect(200)
        .expect(({ body }) => {
          expect(body.completed).toBe(true);
          expect(body.totalTargets).toBe(1);
        });
      const peer = await AgentModel.findOne({
        team: team._id,
        instanceUid: peerUid,
      }).orFail();
      expect(peer.configVersion).toBe(peerBaseline.configVersion);
      expect(peer.offeredHash).toBe(peerBaseline.offeredHash);
      records.push({
        generation: rolled.body.activeRollout.id,
        offeredHash: restored.offeredHash,
        effectiveConfigHash: restored.effectiveConfigHash,
        health: restored.health,
        offeredAt: restored.offeredAt,
        peerOfferedHash: peer.offeredHash,
      });
      previousHash = restored.offeredHash;
    }
    const beforeRestartConfig = await runtimeConfigEvidence(target.id);
    await harness.writeEvidence('rollbacks.json', {
      records,
      beforeRestartConfig,
    });
    const beforeRestart = Date.now();
    await docker('restart', '--time', '10', target.id);
    const resumed = await waitFor(
      team._id.toString(),
      firstUid,
      agent =>
        healthy(agent) &&
        agent.lastSeen.getTime() > beforeRestart &&
        agent.health!.reportedAt.getTime() > beforeRestart,
    );
    expect(resumed.offeredHash).toBe(previousHash);
    const afterRestartConfig = await runtimeConfigEvidence(target.id);
    expect(afterRestartConfig.remoteConfigFileHash).toBe(
      beforeRestartConfig.remoteConfigFileHash,
    );
    expect(afterRestartConfig.normalizedEffectiveHash).toBe(
      beforeRestartConfig.normalizedEffectiveHash,
    );
    await harness.writeEvidence('proof.json', {
      records,
      beforeRestartConfig,
      afterRestartConfig,
      restart: {
        offeredHash: resumed.offeredHash,
        effectiveConfigHash: resumed.effectiveConfigHash,
        health: resumed.health,
      },
    });
  }, 600_000);
});
