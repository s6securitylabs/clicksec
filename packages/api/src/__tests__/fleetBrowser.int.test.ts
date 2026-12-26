import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

import { issueEnrollmentToken } from '@/__tests__/credentialLifecycleTestUtils';
import {
  docker,
  runtimeConfigEvidence,
  supervisorHarness,
} from '@/__tests__/fleetSupervisorRuntimeHarness';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';

jest.retryTimes(0);
const runtime = process.env.CLICKSEC_FLEET_BROWSER_URL
  ? describe
  : describe.skip;
const exec = promisify(execFile);

runtime('live fleet operator browser', () => {
  const server = getServer();
  let harness: Awaited<ReturnType<typeof supervisorHarness>>;
  beforeAll(async () => {
    const url = new URL(process.env.CLICKSEC_FLEET_BROWSER_URL!);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1')
      throw new Error('Browser fixture requires an explicit loopback target');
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

  it('starts a selected rollout and refreshes receipt-bound evidence in an open drawer', async () => {
    const credentials = {
      email: `fleet-${randomUUID()}@example.test`,
      password: `Aa!9${randomUUID()}`,
    };
    const { agent: session, team } = await getLoggedInAgent(
      server,
      credentials,
    );
    harness.protect(team.apiKey);
    harness.protect(credentials.password);
    const instanceId = randomUUID();
    const instanceUid = instanceId.replaceAll('-', '');
    const token = await issueEnrollmentToken(
      session,
      Buffer.from(instanceUid, 'hex'),
      'edge',
    );
    const address = server.getOpampHttpServer().address();
    if (address == null || typeof address === 'string')
      throw new Error('Missing fixture OpAMP port');
    const target = await harness.start(address.port, token.token, instanceId);
    const deadline = Date.now() + 120_000;
    let ready = false;
    while (Date.now() < deadline) {
      const agent = await AgentModel.findOne({ team: team._id, instanceUid });
      if (
        agent?.offeredHash != null &&
        agent.remoteConfigStatus?.status === 'APPLIED' &&
        agent.remoteConfigStatus.lastRemoteConfigHash === agent.offeredHash &&
        agent.health?.healthy &&
        agent.health.appliedConfigHash === agent.offeredHash &&
        agent.offeredAt != null &&
        agent.health.reportedAt >= agent.offeredAt
      ) {
        ready = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    expect(ready).toBe(true);
    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { service: { telemetry: { logs: { level: 'debug' } } } },
        reason: 'Live browser runtime candidate',
      })
      .expect(200);
    await harness.writeEvidence(
      'browser-before-pause.json',
      await runtimeConfigEvidence(target.id),
    );
    await docker('pause', target.id);
    const browserEnv = { ...process.env };
    // Playwright detects an inherited Jest worker even in a separate CLI process.
    delete browserEnv.JEST_WORKER_ID;
    let passed = false;
    let output = '';
    let resume: Promise<boolean> | undefined;
    let concurrentUpdate: Promise<boolean> | undefined;
    let readiness = '';
    try {
      const browser = exec(
        'yarn',
        [
          'workspace',
          '@hyperdx/app',
          'playwright',
          'test',
          '--config',
          'tests/e2e/reference/playwright.reference.config.ts',
          'fleet-health.reference.spec.ts',
        ],
        {
          timeout: 600_000,
          maxBuffer: 2 * 1024 * 1024,
          env: {
            ...browserEnv,
            CLICKSEC_REFERENCE_BASE_URL: process.env.CLICKSEC_FLEET_BROWSER_URL,
            CLICKSEC_REFERENCE_EMAIL: credentials.email,
            CLICKSEC_REFERENCE_PASSWORD: credentials.password,
            CLICKSEC_REFERENCE_AGENT_UID: instanceUid,
            CLICKSEC_REFERENCE_AGENT_LABEL: target.name,
            CLICKSEC_REFERENCE_OUTPUT_DIR: `${harness.directory}/browser`,
          },
        },
      );
      // The browser signals only after asserting the pending state in the open drawer.
      browser.child.stdout?.on('data', (chunk: Buffer) => {
        readiness = (readiness + chunk.toString()).slice(-512);
        if (
          concurrentUpdate == null &&
          readiness.includes('CLICKSEC_FLEET_PREVIEW_READY')
        )
          concurrentUpdate = session
            .put('/fleet-config')
            .timeout({ response: 10_000, deadline: 15_000 })
            .send({
              expectedVersion: 2,
              content: { service: { telemetry: { logs: { level: 'warn' } } } },
              reason:
                'Concurrent operator update while browser confirmation is open',
            })
            .then(
              response => response.status === 200,
              () => false,
            );
        if (resume == null && readiness.includes('CLICKSEC_FLEET_DRAWER_READY'))
          resume = docker('unpause', target.id).then(
            () => true,
            () => false,
          );
      });
      const result = await browser;
      output = result.stdout + result.stderr;
      passed = true;
    } catch (error) {
      // Child-process errors include command output; retain only explicitly redacted text.
      if (error != null && typeof error === 'object') {
        if ('stdout' in error && typeof error.stdout === 'string')
          output += error.stdout;
        if ('stderr' in error && typeof error.stderr === 'string')
          output += error.stderr;
      }
    }
    const resumed = (await resume) ?? false;
    const concurrentlyUpdated = (await concurrentUpdate) ?? false;
    passed = passed && resumed && concurrentlyUpdated;
    for (const secret of [credentials.password, team.apiKey, token.token])
      output = output.split(secret).join('[redacted]');
    await harness.writeEvidence('browser-result.json', {
      passed,
      resumed,
      concurrentlyUpdated,
      output,
    });
    expect(passed).toBe(true);
    const final = await AgentModel.findOne({
      team: team._id,
      instanceUid,
    }).orFail();
    const fleet = await FleetConfigModel.findOne({ team: team._id }).orFail();
    expect(final.configVersion).toBe(2);
    expect(final.health?.appliedConfigHash).toBe(final.offeredHash);
    expect(fleet.version).toBe(5);
    expect(fleet.content.image?.digest).toBe(
      process.env.CLICKSEC_SUPERVISOR_RUNTIME_IMAGE,
    );
    expect(fleet.lastKnownGoodVersion).toBe(2);
    expect(fleet.activeRollout).toBeUndefined();
    await harness.writeEvidence('browser-proof.json', {
      sourceUi: true,
      instanceUid,
      offeredHash: final.offeredHash,
      health: final.health,
      lastKnownGoodVersion: fleet.lastKnownGoodVersion,
      configurationVersion: fleet.version,
      imageIntentDigest: fleet.content.image?.digest,
      imageActuationRequested: false,
    });
  }, 750_000);
});
