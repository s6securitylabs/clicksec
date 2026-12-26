import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import * as config from '@/config';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import Team from '@/models/team';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';
import {
  expectManagedWriterSignalStorageDenials,
  waitForManagedWriterSignalRows,
  waitForManagedWriterSignalSchemas,
} from '@/opamp/__tests__/managedWriterAllSignalsAssertions';
import { rawQuery } from '@/opamp/__tests__/managedWriterBindingIntFixture';
import {
  dropManagedWriterAccounts,
  interruptManagedWriterCollector,
  type ManagedWriterAccount,
  type ManagedWriterCollector,
  managedWriterCollectorImage,
  provisionManagedWriterAccounts,
  startManagedWriterCollector,
  stopManagedWriterCollector,
  writeManagedWriterBindings,
} from '@/opamp/__tests__/managedWriterCollectorFixture';
import {
  managedWriterMarkerPrefix,
  postManagedWriterSignals,
} from '@/opamp/__tests__/managedWriterSignalFixture';
import { waitFor } from '@/routers/api/__tests__/pipelineLifecycleE3TestHelpers';

const enabled = process.env.CLICKSEC_MANAGED_WRITER_COLLECTOR === '1';
const liveDescribe = enabled ? describe : describe.skip;
if (enabled) jest.retryTimes(0);

liveDescribe('managed writer persistent queue rotation', () => {
  jest.setTimeout(180_000);
  const server = getServer();
  const suffix = `${process.pid}_${Date.now()}`;
  const instanceUid = Buffer.from('77000000000000000000000000000001', 'hex');
  const writer = (index: number): ManagedWriterAccount => ({
    database: `clicksec_queue_${index}_${suffix}`,
    username: `clicksec_queue_${index}_${suffix}`,
    password: randomBytes(16).toString('hex'),
  });
  const writers: [ManagedWriterAccount, ManagedWriterAccount] = [
    writer(0),
    writer(1),
  ];
  const rotatedPassword = randomBytes(16).toString('hex');
  let bindingRoot = '',
    bindingFile = '',
    scratch = '';
  let admin: ReturnType<typeof createNativeClient>;
  let adminStarted = false,
    serverStarted = false;
  let collector: ManagedWriterCollector | undefined;
  let teamIds: [string, string] = ['', ''];
  const writeBindings = (passwordFirst?: string) =>
    writeManagedWriterBindings({
      bindingFile,
      bindingRoot,
      includeFirst: true,
      passwordFirst,
      teamIds,
      writers,
    });

  beforeAll(async () => {
    bindingRoot = await mkdtemp(join(tmpdir(), 'clicksec-queue-bindings-'));
    bindingFile = join(bindingRoot, 'bindings.json');
    process.env.CLICKSEC_MANAGED_WRITER_ENABLED = 'true';
    process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE = bindingFile;
    await server.start();
    serverStarted = true;
    await AgentModel.init();
    scratch = await mkdtemp(join(tmpdir(), 'clicksec-queue-collector-'));
    admin = createNativeClient({
      url: config.CLICKHOUSE_HOST,
      username: 'default',
      password: '',
    });
    adminStarted = true;
  });

  afterAll(async () => {
    delete process.env.CLICKSEC_MANAGED_WRITER_ENABLED;
    delete process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE;
    const failures: unknown[] = [];
    const attempt = async (action: () => Promise<unknown>) => {
      try {
        await action();
      } catch (error) {
        failures.push(error);
      }
    };
    if (collector != null) {
      await attempt(() => stopManagedWriterCollector(collector!));
    }
    if (adminStarted) {
      await attempt(() => dropManagedWriterAccounts(admin, writers));
      await attempt(() => admin.close());
    }
    if (serverStarted) {
      await attempt(() => server.clearDBs());
      await attempt(() => server.stop());
    }
    if (bindingRoot) {
      await attempt(() => rm(bindingRoot, { recursive: true, force: true }));
    }
    if (scratch) {
      await attempt(() => rm(scratch, { recursive: true, force: true }));
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'managed writer queue cleanup failed');
    }
  });

  it('drains accepted all-signal records after a hard restart with rotated storage credentials', async () => {
    const { team: teamA } = await getLoggedInAgent(server);
    await Team.findByIdAndUpdate(teamA._id, {
      collectorAuthenticationEnforced: true,
    });
    const teamB = await Team.create({
      name: 'Managed Queue Team B',
      collectorAuthenticationEnforced: true,
    });
    teamIds = [teamA._id.toString(), teamB._id.toString()];
    await waitForManagedWriterSignalSchemas(admin);
    await provisionManagedWriterAccounts(admin, writers);
    await writeBindings();
    const credential = await createEnrollmentCredential(
      teamA._id,
      instanceUid,
      'gateway',
    );
    const { image, network } = await managedWriterCollectorImage();
    const start = () =>
      startManagedWriterCollector({
        credential,
        image,
        instanceUid,
        name: `clicksec-queue-writer-${process.pid}`,
        network,
        scratch,
      });
    collector = await start();
    const initial = await waitFor('queue writer config applied', async () => {
      const agent = await AgentModel.findOne({
        team: teamA._id,
        'remoteConfigStatus.status': 'APPLIED',
      }).lean();
      return agent?.offeredHash != null &&
        agent.remoteConfigStatus?.lastRemoteConfigHash === agent.offeredHash
        ? agent
        : undefined;
    });
    expect(initial.offeredHash).toMatch(/^[a-f0-9]{64}$/u);
    const databases = [writers[0].database, writers[1].database, 'default'];
    const crossTeam = async (prefix: string) =>
      waitFor(`${prefix} cross-team responses`, async () => {
        try {
          return await postManagedWriterSignals(
            collector!.port,
            teamB.apiKey,
            prefix,
            teamIds[0],
          );
        } catch {
          return undefined;
        }
      });
    expect(await crossTeam('wrong-team-before-queue')).toEqual([
      401, 401, 401, 401,
    ]);
    await waitForManagedWriterSignalRows(admin, databases, [[], [], []]);
    await expectManagedWriterSignalStorageDenials(writers);

    await admin.command({
      query: `ALTER USER ${writers[0].username} IDENTIFIED WITH plaintext_password BY '${rotatedPassword}'`,
    });
    const stale = await rawQuery(
      writers[0].username,
      writers[0].password,
      `INSERT INTO ${writers[0].database}.otel_logs (Body) VALUES ('${managedWriterMarkerPrefix}stale-queue')`,
    );
    expect(stale.status).toBeGreaterThanOrEqual(400);
    expect(stale.body).toMatch(/Code: 516\b/u);

    const originalCollector = collector;
    await interruptManagedWriterCollector(originalCollector);
    const staleCollector = await start();
    collector = staleCollector;
    expect(collector.volume).toBe(originalCollector.volume);
    expect(await crossTeam('wrong-team-stale-queue')).toEqual([
      401, 401, 401, 401,
    ]);
    expect(
      await postManagedWriterSignals(
        collector.port,
        teamA.apiKey,
        'queued-a',
        teamIds[1],
      ),
    ).toEqual([200, 200, 200, 200]);
    await waitForManagedWriterSignalRows(admin, databases, [[], [], []]);

    const queuedCollector = collector;
    await interruptManagedWriterCollector(queuedCollector);
    await waitForManagedWriterSignalRows(admin, databases, [[], [], []]);
    await writeBindings(rotatedPassword);
    const recoveredCollector = await start();
    collector = recoveredCollector;
    expect(collector.volume).toBe(queuedCollector.volume);
    await waitFor('rotated queue writer config applied', async () => {
      const agent = await AgentModel.findOne({
        team: teamA._id,
        offeredHash: { $ne: initial.offeredHash },
        'remoteConfigStatus.status': 'APPLIED',
      }).lean();
      return agent?.offeredHash != null &&
        agent.remoteConfigStatus?.lastRemoteConfigHash === agent.offeredHash
        ? agent
        : undefined;
    });
    expect(await crossTeam('wrong-team-after-queue')).toEqual([
      401, 401, 401, 401,
    ]);
    await waitForManagedWriterSignalRows(admin, databases, [
      ['queued-a'],
      [],
      [],
    ]);
    expect(
      await postManagedWriterSignals(
        collector.port,
        teamA.apiKey,
        'fresh-a',
        teamIds[1],
      ),
    ).toEqual([200, 200, 200, 200]);
    await waitForManagedWriterSignalRows(admin, databases, [
      ['fresh-a', 'queued-a'],
      [],
      [],
    ]);
  }, 180_000);
});
