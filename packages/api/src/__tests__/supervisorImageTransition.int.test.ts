import { randomUUID } from 'node:crypto';

import { issueEnrollmentToken } from '@/__tests__/credentialLifecycleTestUtils';
import { supervisorHarness } from '@/__tests__/fleetSupervisorRuntimeHarness';
import {
  assertDistinctLocalImages,
  containerIp,
  healthy,
  imageId,
  markerCounts,
  sendLog,
  stateMount,
  waitAgent,
  waitCompleted,
} from '@/__tests__/supervisorImageTransitionSupport';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';

jest.retryTimes(0);
const priorImage = process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE;
const currentImage = process.env.CLICKSEC_SUPERVISOR_UPGRADE_IMAGE;
// Name the Collector version of the prior image when it is an older one.
const priorVersion =
  process.env.CLICKSEC_SUPERVISOR_RUNTIME_VERSION ?? '0.167.0';
const runtime = priorImage && currentImage ? describe : describe.skip;

runtime('source-bound supervisor image transition', () => {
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

  it('keeps the selected member and peer truthful through current-image upgrade and rollback', async () => {
    if (!priorImage || !currentImage) throw new Error('Missing pinned images');
    await assertDistinctLocalImages(priorImage, currentImage);
    const { agent: session, team } = await getLoggedInAgent(server);
    harness.protect(team.apiKey);
    const address = server.getOpampHttpServer().address();
    if (address == null || typeof address === 'string')
      throw new Error('Missing OpAMP fixture port');
    const selectedId = randomUUID();
    const peerId = randomUUID();
    const selectedUid = selectedId.replaceAll('-', '');
    const peerUid = peerId.replaceAll('-', '');
    const selectedEnrollment = await issueEnrollmentToken(
      session,
      Buffer.from(selectedUid, 'hex'),
      'edge',
    );
    const peerEnrollment = await issueEnrollmentToken(
      session,
      Buffer.from(peerUid, 'hex'),
      'edge',
    );
    let selected = await harness.start(
      address.port,
      selectedEnrollment.token,
      selectedId,
    );
    const peer = await harness.start(
      address.port,
      peerEnrollment.token,
      peerId,
    );
    const teamId = team._id.toString();
    await waitAgent(teamId, selectedUid, healthy);
    const peerBaseline = await waitAgent(teamId, peerUid, healthy);
    expect(await imageId(selected.id)).toBe(priorImage);
    expect(await imageId(peer.id)).toBe(priorImage);
    const originalState = await stateMount(selected.id);
    const selector = { labels: { 'compose-service': selected.name } };
    const priorIntent = {
      repository: 'clicksec-p3-s20-local',
      digest: priorImage,
      expectedServiceVersion: priorVersion,
    };
    const currentIntent = {
      repository: 'clicksec-p3-s28-local',
      digest: currentImage,
      expectedServiceVersion: '0.167.0',
    };
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { image: priorIntent },
        reason: 'Pin local prior image',
      })
      .expect(200);
    await session
      .post('/fleet-config/rollouts')
      .send({
        selector,
        expectedVersion: 2,
        toVersion: 2,
        reason: 'Establish prior image LKG',
      })
      .expect(201);
    const baselineRestart = await harness.recreate(
      selected,
      address.port,
      team.apiKey,
      selectedId,
    );
    selected = baselineRestart;
    await waitAgent(
      teamId,
      selectedUid,
      agent =>
        healthy(agent) &&
        agent.configVersion === 2 &&
        agent.lastSeen.getTime() > baselineRestart.startedAt,
    );
    const baselineStatus = await waitCompleted(() =>
      session.get('/fleet-config/rollouts/status').expect(200),
    );
    expect(await imageId(selected.id)).toBe(priorImage);

    const marker = `CLICKSEC-S54-${randomUUID()}`;
    const { count, waitCount } = markerCounts(marker);
    expect(
      await sendLog(
        await containerIp(selected.id),
        team.apiKey,
        `${marker}-prior`,
      ),
    ).toBe(200);
    await waitCount('prior');

    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 2,
        content: { image: currentIntent },
        reason: 'Stage current image',
      })
      .expect(200);
    const preview = await session
      .post('/fleet-config/rollouts/preview')
      .send({ selector, toVersion: 3 })
      .expect(200);
    expect(preview.body).toMatchObject({
      imageIntent: currentIntent,
      targetCount: 1,
      truncated: false,
    });
    await session
      .post('/fleet-config/rollouts')
      .send({
        selector,
        expectedVersion: 3,
        toVersion: 3,
        reason: 'Select current image',
      })
      .expect(201);
    const priorIp = await containerIp(selected.id);
    const transitionStartedAt = Date.now();
    const currentRestart = await harness.recreate(
      selected,
      address.port,
      team.apiKey,
      selectedId,
      async () => {
        await expect(
          sendLog(priorIp, team.apiKey, `${marker}-held`),
        ).rejects.toThrow();
      },
      currentImage,
    );
    selected = currentRestart;
    expect(await imageId(selected.id)).toBe(currentImage);
    expect(await stateMount(selected.id)).toBe(originalState);
    const current = await waitAgent(
      teamId,
      selectedUid,
      agent =>
        healthy(agent) &&
        agent.configVersion === 3 &&
        agent.lastSeen.getTime() > currentRestart.startedAt,
    );
    expect(
      await sendLog(
        await containerIp(selected.id),
        team.apiKey,
        `${marker}-held`,
      ),
    ).toBe(200);
    expect(
      await sendLog(
        await containerIp(selected.id),
        team.apiKey,
        `${marker}-current`,
      ),
    ).toBe(200);
    await Promise.all([waitCount('held'), waitCount('current')]);
    const upgradeRecoveredAt = Date.now();
    const upgradedStatus = await session
      .get('/fleet-config/rollouts/status')
      .expect(200);
    expect(upgradedStatus.body).toMatchObject({
      aggregate: 'healthy',
      completed: false,
      activeRollout: { toVersion: 3 },
    });
    const peerAfter = await AgentModel.findOne({
      team: team._id,
      instanceUid: peerUid,
    }).orFail();
    expect(peerAfter.configVersion).toBe(peerBaseline.configVersion);
    expect(peerAfter.offeredHash).toBe(peerBaseline.offeredHash);
    expect(await imageId(peer.id)).toBe(priorImage);

    const rollbackStartedAt = Date.now();
    const rollback = await session
      .post('/fleet-config/rollbacks')
      .send({
        selector,
        expectedVersion: 3,
        reason: 'Restore source-bound prior image',
      })
      .expect(201);
    expect(rollback.body.activeRollout.toVersion).toBe(2);
    const priorRestart = await harness.recreate(
      selected,
      address.port,
      team.apiKey,
      selectedId,
      undefined,
      priorImage,
    );
    selected = priorRestart;
    expect(await imageId(selected.id)).toBe(priorImage);
    expect(await stateMount(selected.id)).toBe(originalState);
    const restored = await waitAgent(
      teamId,
      selectedUid,
      agent =>
        healthy(agent) &&
        agent.configVersion === 2 &&
        agent.lastSeen.getTime() > priorRestart.startedAt,
    );
    expect(
      await sendLog(
        await containerIp(selected.id),
        team.apiKey,
        `${marker}-restored`,
      ),
    ).toBe(200);
    await waitCount('restored');
    const rollbackRecoveredAt = Date.now();
    const restoredStatus = await waitCompleted(() =>
      session.get('/fleet-config/rollouts/status').expect(200),
    );
    for (const suffix of ['prior', 'held', 'current', 'restored'])
      expect(await count(suffix)).toBe(1);
    await harness.writeEvidence('image-transition.json', {
      priorImage,
      currentImage,
      selectedStateMount: originalState,
      priorFleetStatus: baselineStatus.aggregate,
      currentFleetStatus: upgradedStatus.body.aggregate,
      restoredFleetStatus: restoredStatus.aggregate,
      currentHealth: current.health,
      restoredHealth: restored.health,
      transitionStartToStoredMs: upgradeRecoveredAt - transitionStartedAt,
      rollbackStartToStoredMs: rollbackRecoveredAt - rollbackStartedAt,
      peerImage: await imageId(peer.id),
      storedMarkerCount: 4,
    });
  }, 720_000);
});
