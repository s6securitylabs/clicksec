import { randomUUID } from 'node:crypto';
import { request } from 'node:http';

import { z } from 'zod';

import { issueEnrollmentToken } from '@/__tests__/credentialLifecycleTestUtils';
import {
  docker,
  supervisorHarness,
} from '@/__tests__/fleetSupervisorRuntimeHarness';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel, type IAgent } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import Team from '@/models/team';
import { VersionHistoryModel } from '@/models/versionHistory';

jest.retryTimes(0);
const runtime = process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE
  ? describe
  : describe.skip;
const rotatedKey = z.object({ newApiKey: z.string() });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const healthy = (agent: IAgent) =>
  agent.offeredHash != null &&
  agent.remoteConfigStatus?.status === 'APPLIED' &&
  agent.remoteConfigStatus.lastRemoteConfigHash === agent.offeredHash &&
  agent.health?.healthy === true &&
  agent.health.appliedConfigHash === agent.offeredHash;

const waitForAgent = async (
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
  throw new Error('Credential supervisor convergence timed out');
};

const containerIp = (id: string) =>
  docker(
    'inspect',
    id,
    '--format',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
  );
const stateMount = (id: string) =>
  docker(
    'inspect',
    id,
    '--format',
    '{{range .Mounts}}{{if eq .Destination "/etc/otel/supervisor-data"}}{{.Source}}{{end}}{{end}}',
  );

const eventTimestamps = new Map<string, string>();
const postLog = (host: string, credential: string, marker: string) =>
  new Promise<number>((done, reject) => {
    const timeUnixNano =
      eventTimestamps.get(marker) ??
      (BigInt(Date.now()) * 1_000_000n).toString();
    eventTimestamps.set(marker, timeUnixNano);
    const body = JSON.stringify({
      resourceLogs: [
        {
          scopeLogs: [
            { logRecords: [{ timeUnixNano, body: { stringValue: marker } }] },
          ],
        },
      ],
    });
    const req = request(
      {
        host,
        port: 4318,
        path: '/v1/logs',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          Authorization: credential,
        },
      },
      response => {
        response.resume();
        response.once('end', () => done(response.statusCode ?? 0));
      },
    );
    req.setTimeout(2_000, () => req.destroy(new Error('OTLP timeout')));
    req.once('error', reject);
    req.end(body);
  });

const sendUntilAccepted = async (
  host: string,
  credential: string,
  marker: string,
) => {
  const deadline = Date.now() + 60_000;
  let lastStatus = 0;
  while (Date.now() < deadline) {
    try {
      lastStatus = await postLog(host, credential, marker);
      if (lastStatus === 200) return;
    } catch {
      // The sender retains the same event while the supervisor restarts.
    }
    await delay(500);
  }
  throw new Error(`OTLP sender never recovered: ${lastStatus}`);
};

runtime('operator-managed supervisor ingestion-key rotation', () => {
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

  it('measures restart interruption and retains every sender-retried log across grace and expiry', async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    const oldKey = team.apiKey;
    harness.protect(oldKey);
    const address = server.getOpampHttpServer().address();
    if (address == null || typeof address === 'string')
      throw new Error('Missing OpAMP fixture port');
    const instanceId = randomUUID();
    const instanceUid = instanceId.replaceAll('-', '');
    const enrollment = await issueEnrollmentToken(
      session,
      Buffer.from(instanceUid, 'hex'),
      'edge',
    );
    const enrolled = await harness.start(
      address.port,
      enrollment.token,
      instanceId,
    );
    await waitForAgent(team._id.toString(), instanceUid, healthy);
    let active = await harness.recreate(
      enrolled,
      address.port,
      oldKey,
      instanceId,
    );
    const oldAgent = await waitForAgent(
      team._id.toString(),
      instanceUid,
      candidate =>
        healthy(candidate) && candidate.lastSeen.getTime() > active.startedAt,
    );
    const oldIp = await containerIp(active.id);
    const originalState = await stateMount(active.id);
    const markerBase = `CLICKSEC-S53-${randomUUID()}`;
    const before = `${markerBase}-before`;
    const grace = `${markerBase}-grace`;
    const pending = `${markerBase}-pending`;
    const after = `${markerBase}-after`;
    const expired = `${markerBase}-expired`;
    const currentProbe = `${markerBase}-current-probe`;
    const count = async (marker: string) =>
      Number(
        await docker(
          'exec',
          `${process.env.CLICKSEC_SUPERVISOR_RUNTIME_PROJECT}-ch-server-1`,
          'clickhouse-client',
          '-q',
          `SELECT count() FROM default.otel_logs WHERE Body = '${marker}'`,
        ),
      );
    const waitCount = async (marker: string) => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        if ((await count(marker)) === 1) return;
        await delay(500);
      }
      throw new Error(`Expected exactly one stored ${marker}`);
    };
    await sendUntilAccepted(oldIp, oldKey, before);
    await waitCount(before);

    const rotated = await session
      .patch('/team/apiKey')
      .send({ gracePeriodMinutes: 5 })
      .expect(200);
    const newKey = rotatedKey.parse(rotated.body).newApiKey;
    harness.protect(newKey);
    const duringGrace = await waitForAgent(
      team._id.toString(),
      instanceUid,
      candidate =>
        healthy(candidate) && candidate.offeredHash !== oldAgent.offeredHash,
    );
    await sendUntilAccepted(oldIp, oldKey, grace);
    await waitCount(grace);
    expect(await postLog(oldIp, newKey, currentProbe)).toBe(200);
    await waitCount(currentProbe);

    const stoppedIp = oldIp;
    let unavailableAt = 0;
    active = await harness.recreate(
      active,
      address.port,
      newKey,
      instanceId,
      async () => {
        unavailableAt = Date.now();
        await expect(postLog(stoppedIp, newKey, pending)).rejects.toThrow();
      },
    );
    const resumed = await waitForAgent(
      team._id.toString(),
      instanceUid,
      candidate =>
        healthy(candidate) && candidate.lastSeen.getTime() > active.startedAt,
    );
    expect(await stateMount(active.id)).toBe(originalState);
    const newIp = await containerIp(active.id);
    await sendUntilAccepted(newIp, newKey, pending);
    await sendUntilAccepted(newIp, newKey, after);
    await Promise.all([waitCount(pending), waitCount(after)]);
    const recoveredAt = Date.now();
    expect(recoveredAt).toBeGreaterThan(unavailableAt);

    await Team.updateOne(
      { _id: team._id },
      { $set: { previousApiKeyExpiresAt: new Date(0) } },
    );
    await waitForAgent(
      team._id.toString(),
      instanceUid,
      candidate =>
        healthy(candidate) && candidate.offeredHash !== duringGrace.offeredHash,
    );
    const rejected = `${markerBase}-rejected`;
    expect([401, 403]).toContain(await postLog(newIp, oldKey, rejected));
    await sendUntilAccepted(newIp, newKey, expired);
    await waitCount(expired);
    expect(await count(rejected)).toBe(0);
    for (const marker of [before, grace, currentProbe, pending, after, expired])
      expect(await count(marker)).toBe(1);
    await harness.writeEvidence('credential-rotation.json', {
      image: process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE,
      sharedStateMount: originalState,
      originalHealth: oldAgent.health,
      graceHealth: duringGrace.health,
      resumedHealth: resumed.health,
      restartMs: active.startedAt - unavailableAt,
      endToEndRecoveryMs: recoveredAt - unavailableAt,
      markerCount: 6,
      senderHeldDuringRestart: pending,
      oldKeyRefusedAfterExpiry: true,
    });
  }, 360_000);
});
