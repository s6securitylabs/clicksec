import '@/__tests__/fleetSupervisorMetrics';

import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';

import { issueEnrollmentToken } from '@/__tests__/credentialLifecycleTestUtils';
import {
  healthProofRequestCount,
  stopRuntimeMetrics,
} from '@/__tests__/fleetSupervisorMetrics';
import {
  docker,
  supervisorHarness,
} from '@/__tests__/fleetSupervisorRuntimeHarness';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AGENT_STALE_AFTER_MS } from '@/fleet/agentStatus';
import { AgentModel, type IAgent } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';

jest.retryTimes(0);
const runtime = process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE
  ? describe
  : describe.skip;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const healthy = (agent: IAgent) =>
  agent.offeredHash != null &&
  agent.remoteConfigStatus?.status === 'APPLIED' &&
  agent.remoteConfigStatus.lastRemoteConfigHash === agent.offeredHash &&
  agent.health?.healthy === true &&
  agent.health.appliedConfigHash === agent.offeredHash &&
  agent.offeredAt != null &&
  agent.health.reportedAt >= agent.offeredAt;
const waitFor = async (
  team: string,
  instanceUid: string,
  predicate: (agent: IAgent) => boolean,
) => {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const agent = await AgentModel.findOne({ team, instanceUid });
    if (agent != null && predicate(agent)) return agent;
    await delay(500);
  }
  throw new Error('Runtime agent proof timed out');
};

runtime('pinned supervisor failure and staleness', () => {
  const server = getServer();
  let harness: Awaited<ReturnType<typeof supervisorHarness>>;
  let target: { id: string; name: string } | undefined;
  let requests = 0;
  const countRequest = (request: IncomingMessage) => {
    if (request.url === '/v1/opamp') requests++;
  };
  beforeAll(async () => {
    await server.start();
    await Promise.all([
      AgentModel.init(),
      FleetConfigModel.init(),
      VersionHistoryModel.init(),
    ]);
    server.getOpampHttpServer().prependListener('request', countRequest);
  });
  beforeEach(async () => {
    await server.clearDBs();
    harness = await supervisorHarness();
    target = undefined;
    requests = 0;
  });
  afterEach(async () => {
    if (
      target != null &&
      (await docker('inspect', target.id, '--format', '{{.State.Paused}}')) ===
        'true'
    )
      await docker('unpause', target.id);
    await harness.close();
  });
  afterAll(async () => {
    server.getOpampHttpServer().off('request', countRequest);
    await server.clearDBs();
    await server.stop();
    await stopRuntimeMetrics();
  });
  const enroll = async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    harness.protect(team.apiKey);
    const address = server.getOpampHttpServer().address();
    if (address == null || typeof address === 'string')
      throw new Error('Missing OpAMP fixture port');
    const instanceId = randomUUID();
    const instanceUid = instanceId.replaceAll('-', '');
    const token = await issueEnrollmentToken(
      session,
      Buffer.from(instanceUid, 'hex'),
      'edge',
    );
    target = await harness.start(address.port, token.token, instanceId);
    await waitFor(team._id.toString(), instanceUid, healthy);
    expect(requests).toBeGreaterThan(0);
    expect(await healthProofRequestCount()).toBeGreaterThan(0);
    return {
      session,
      team,
      instanceUid,
      container: target,
      selector: { labels: { 'compose-service': target.name } },
    };
  };
  const snapshot = async (id: string, name: string) => {
    const identity = await docker(
      'inspect',
      id,
      '--format',
      '{{.Image}} {{index .Config.Labels "clicksec.runtime.owner"}}',
    );
    expect(identity).toBe(
      `${process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE} ${process.env.CLICKSEC_SUPERVISOR_RUNTIME_PROJECT}`,
    );
    const backup = await mkdtemp(path.join(harness.directory, `${name}-`));
    await docker('cp', `${id}:/etc/otel/supervisor-data/.`, backup);
    await harness.writeEvidence(`${name}-rollback.json`, {
      backup,
      identity,
      instruction:
        'Stop only this captured container and restore its supervisor-data from this private snapshot before recreating it with the same pinned image and enrollment. No production target is involved.',
    });
  };

  it('blocks a real failed Collector, preserves LKG and recovers through rollback', async () => {
    const { session, team, instanceUid, container, selector } = await enroll();
    await snapshot(container.id, 'before-invalid-config');
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: {
          service: { telemetry: { logs: { level: 'not-a-real-level' } } },
        },
        reason: 'Owned invalid Collector fault',
      })
      .expect(200);
    const started = await session
      .post('/fleet-config/rollouts')
      .send({
        selector,
        expectedVersion: 2,
        toVersion: 2,
        reason: 'Prove real unhealthy Collector refusal',
      })
      .expect(201);
    const deadline = Date.now() + 150_000;
    let failed = false;
    while (Date.now() < deadline) {
      const status = await session
        .get('/fleet-config/rollouts/status')
        .expect(200);
      expect(status.body.completed).toBe(false);
      if (status.body.aggregate === 'failed') {
        failed = true;
        break;
      }
      await delay(500);
    }
    expect(failed).toBe(true);
    const fleet = await FleetConfigModel.findOne({ team: team._id }).orFail();
    expect(fleet.lastKnownGoodVersion).toBe(1);
    expect(fleet.activeRollout?.id).toBe(started.body.activeRollout.id);
    const broken = await AgentModel.findOne({
      team: team._id,
      instanceUid,
    }).orFail();
    expect(broken.health?.healthy).toBe(false);
    const beforeProofRequests = await healthProofRequestCount();
    const sampledAt = Date.now();
    const beforeRequests = requests;
    await delay(10_000);
    const failedRequestRate =
      (requests - beforeRequests) / ((Date.now() - sampledAt) / 1000);
    const sampledRequests = requests - beforeRequests;
    const proofRequests =
      (await healthProofRequestCount()) - beforeProofRequests;
    const sampledUntil = Date.now();
    const rollbackAt = Date.now();
    const rollback = await session
      .post('/fleet-config/rollbacks')
      .send({
        selector,
        expectedVersion: 2,
        reason: 'Restore after actual Collector failure',
      })
      .expect(201);
    const restored = await waitFor(
      team._id.toString(),
      instanceUid,
      agent =>
        healthy(agent) &&
        agent.offeredRolloutId === rollback.body.activeRollout.id,
    );
    expect(restored.configVersion).toBe(1);
    await session
      .get('/fleet-config/rollouts/status')
      .expect(200)
      .expect(({ body }) => expect(body.completed).toBe(true));
    await harness.writeEvidence('failure-proof.json', {
      generation: started.body.activeRollout.id,
      failedRemoteStatus: broken.remoteConfigStatus?.status,
      failedHealth: broken.health,
      failedRequestRate,
      sample: {
        sampledAt,
        sampledUntil,
        proofRequests,
        totalRequests: sampledRequests,
      },
      rollbackGeneration: rollback.body.activeRollout.id,
      recoveryMs: Date.now() - rollbackAt,
      restoredHealth: restored.health,
    });
    expect(proofRequests).toBeLessThanOrEqual(1);
  }, 360_000);

  it('blocks a paused member through the real freshness window and converges after resume', async () => {
    const { session, team, instanceUid, container, selector } = await enroll();
    await snapshot(container.id, 'before-pause');
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { service: { telemetry: { logs: { level: 'debug' } } } },
        reason: 'Owned stale-member candidate',
      })
      .expect(200);
    await docker('pause', container.id);
    const started = await session
      .post('/fleet-config/rollouts')
      .send({
        selector,
        expectedVersion: 2,
        toVersion: 2,
        reason: 'Prove actual stale member blocks success',
      })
      .expect(201);
    const before = await AgentModel.findOne({
      team: team._id,
      instanceUid,
    }).orFail();
    const deadline = before.lastSeen.getTime() + AGENT_STALE_AFTER_MS + 15_000;
    let stale = false;
    while (Date.now() < deadline) {
      const status = await session
        .get('/fleet-config/rollouts/status')
        .expect(200);
      expect(status.body.completed).toBe(false);
      expect(status.body.totalTargets).toBe(1);
      if (status.body.counts.stale === 1) {
        stale = true;
        break;
      }
      await delay(1000);
    }
    expect(stale).toBe(true);
    const fleet = await FleetConfigModel.findOne({ team: team._id }).orFail();
    expect(fleet.lastKnownGoodVersion).toBe(1);
    const resumeAt = Date.now();
    await docker('unpause', container.id);
    const resumed = await waitFor(
      team._id.toString(),
      instanceUid,
      agent =>
        healthy(agent) &&
        agent.offeredRolloutId === started.body.activeRollout.id,
    );
    await session
      .get('/fleet-config/rollouts/status')
      .expect(200)
      .expect(({ body }) => expect(body.completed).toBe(true));
    await harness.writeEvidence('stale-proof.json', {
      generation: started.body.activeRollout.id,
      pausedLastSeen: before.lastSeen,
      staleObservedAt: new Date(resumeAt),
      freshnessWindowMs: AGENT_STALE_AFTER_MS,
      recoveryMs: Date.now() - resumeAt,
      resumedHealth: resumed.health,
    });
  }, 480_000);
});
