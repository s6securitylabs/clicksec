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
  waitForManagedWriterSignalBoundaries,
  waitForManagedWriterSignalRows,
  waitForManagedWriterSignalSchemas,
} from '@/opamp/__tests__/managedWriterAllSignalsAssertions';
import { rawQuery } from '@/opamp/__tests__/managedWriterBindingIntFixture';
import {
  dropManagedWriterAccounts,
  type ManagedWriterAccount,
  type ManagedWriterCollector,
  managedWriterCollectorImage,
  provisionManagedWriterAccounts,
  readManagedWriterCollectorChildPid,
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

liveDescribe('managed writer all-signal physical boundary', () => {
  jest.setTimeout(180_000);
  const server = getServer();
  const suffix = `${process.pid}_${Date.now()}`;
  const uidA = Buffer.from('75000000000000000000000000000001', 'hex');
  const uidB = Buffer.from('76000000000000000000000000000002', 'hex');
  const writer = (index: number): ManagedWriterAccount => ({
    database: `clicksec_signals_${index}_${suffix}`,
    username: `clicksec_signals_${index}_${suffix}`,
    password: randomBytes(16).toString('hex'),
  });
  const writers: [ManagedWriterAccount, ManagedWriterAccount] = [
    writer(0),
    writer(1),
  ];
  const rotatedPassword = randomBytes(16).toString('hex');
  const collectors: ManagedWriterCollector[] = [];
  let bindingRoot = '',
    bindingFile = '',
    scratch = '';
  let admin: ReturnType<typeof createNativeClient>;
  let adminStarted = false,
    serverStarted = false;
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
    bindingRoot = await mkdtemp(join(tmpdir(), 'clicksec-signal-bindings-'));
    bindingFile = join(bindingRoot, 'bindings.json');
    process.env.CLICKSEC_MANAGED_WRITER_ENABLED = 'true';
    process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE = bindingFile;
    await server.start();
    serverStarted = true;
    await AgentModel.init();
    scratch = await mkdtemp(join(tmpdir(), 'clicksec-signal-collector-'));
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
    await Promise.all(
      collectors.map(collector =>
        attempt(() => stopManagedWriterCollector(collector)),
      ),
    );
    if (adminStarted) {
      await attempt(() => dropManagedWriterAccounts(admin, writers));
      await attempt(() => admin.close());
    }
    if (serverStarted) {
      await attempt(() => server.clearDBs());
      await attempt(() => server.stop());
    }
    if (bindingRoot)
      await attempt(() => rm(bindingRoot, { recursive: true, force: true }));
    if (scratch)
      await attempt(() => rm(scratch, { recursive: true, force: true }));
    if (failures.length > 0)
      throw new AggregateError(failures, 'managed writer cleanup failed');
  });

  it('isolates all packaged signal writers and recovers them after rotation', async () => {
    const { team: teamA } = await getLoggedInAgent(server);
    await Team.findByIdAndUpdate(teamA._id, {
      collectorAuthenticationEnforced: true,
    });
    const teamB = await Team.create({
      name: 'Managed Signal Writer Team B',
      collectorAuthenticationEnforced: true,
    });
    teamIds = [teamA._id.toString(), teamB._id.toString()];
    await waitForManagedWriterSignalSchemas(admin);
    await provisionManagedWriterAccounts(admin, writers);
    await writeBindings();

    const [credentialA, credentialB] = await Promise.all([
      createEnrollmentCredential(teamA._id, uidA, 'gateway'),
      createEnrollmentCredential(teamB._id, uidB, 'gateway'),
    ]);
    const { image, network } = await managedWriterCollectorImage();
    collectors.push(
      await startManagedWriterCollector({
        credential: credentialA,
        image,
        instanceUid: uidA,
        name: `clicksec-signal-writer-0-${process.pid}`,
        network,
        scratch,
      }),
    );
    collectors.push(
      await startManagedWriterCollector({
        credential: credentialB,
        image,
        instanceUid: uidB,
        name: `clicksec-signal-writer-1-${process.pid}`,
        network,
        scratch,
      }),
    );

    const agents = await waitFor(
      'both all-signal configs applied',
      async () => {
        const current = await AgentModel.find({
          team: { $in: [teamA._id, teamB._id] },
        }).lean();
        return current.length === 2 &&
          current.every(
            agent =>
              agent.offeredHash != null &&
              agent.remoteConfigStatus?.status === 'APPLIED' &&
              agent.remoteConfigStatus.lastRemoteConfigHash ===
                agent.offeredHash,
          )
          ? current
          : undefined;
      },
    );
    const appliedA = agents.find(agent => agent.team.toString() === teamIds[0]);
    expect(appliedA?.offeredHash).toMatch(/^[a-f0-9]{64}$/u);
    const markerDatabases = [
      ...writers.map(value => value.database),
      'default',
    ];

    const crossStatuses = await waitForManagedWriterSignalBoundaries({
      collectors: [collectors[0], collectors[1]],
      teamApiKeys: [teamA.apiKey, teamB.apiKey],
      teamIds,
    });
    expect(crossStatuses).toEqual([
      [401, 401, 401, 401],
      [401, 401, 401, 401],
    ]);
    await waitForManagedWriterSignalRows(admin, markerDatabases, [[], [], []]);

    expect(
      await Promise.all([
        postManagedWriterSignals(
          collectors[0].port,
          teamA.apiKey,
          'own-a',
          teamIds[1],
        ),
        postManagedWriterSignals(
          collectors[1].port,
          teamB.apiKey,
          'own-b',
          teamIds[0],
        ),
      ]),
    ).toEqual([
      [200, 200, 200, 200],
      [200, 200, 200, 200],
    ]);
    await waitForManagedWriterSignalRows(admin, markerDatabases, [
      ['own-a'],
      ['own-b'],
      [],
    ]);
    const initialPid = await readManagedWriterCollectorChildPid(
      collectors[0].name,
    );
    expect(initialPid).toBeDefined();
    await expectManagedWriterSignalStorageDenials(writers);

    await admin.command({
      query: `ALTER USER ${writers[0].username} IDENTIFIED WITH plaintext_password BY '${rotatedPassword}'`,
    });
    const stale = await rawQuery(
      writers[0].username,
      writers[0].password,
      `INSERT INTO ${writers[0].database}.otel_logs (Body) VALUES ('${managedWriterMarkerPrefix}stale-all-signals')`,
    );
    expect(stale.status).toBeGreaterThanOrEqual(400);
    expect(stale.body).toMatch(/Code: 516\b/u);
    await writeBindings(rotatedPassword);
    const rotatedHash = await waitFor(
      'changed all-signal writer offer',
      async () => {
        const agent = await AgentModel.findOne({
          team: teamA._id,
          offeredHash: { $ne: appliedA?.offeredHash },
        }).lean();
        return agent?.offeredHash ?? undefined;
      },
    );
    await waitFor('changed all-signal writer applied', async () => {
      const agent = await AgentModel.findOne({
        team: teamA._id,
        offeredHash: rotatedHash,
        'remoteConfigStatus.status': 'APPLIED',
        'remoteConfigStatus.lastRemoteConfigHash': rotatedHash,
      }).lean();
      return agent ?? undefined;
    });
    await waitFor('all-signal Collector child restarted', async () => {
      const pid = await readManagedWriterCollectorChildPid(collectors[0].name);
      return pid != null && pid !== initialPid ? pid : undefined;
    });
    expect(
      await waitForManagedWriterSignalBoundaries({
        collectors: [collectors[0], collectors[1]],
        markerPrefix: 'wrong-team-rotated',
        teamApiKeys: [teamA.apiKey, teamB.apiKey],
        teamIds,
      }),
    ).toEqual([
      [401, 401, 401, 401],
      [401, 401, 401, 401],
    ]);
    expect(
      await Promise.all([
        postManagedWriterSignals(
          collectors[0].port,
          teamA.apiKey,
          'rotated-a',
          teamIds[1],
        ),
        postManagedWriterSignals(
          collectors[1].port,
          teamB.apiKey,
          'unaffected-b',
          teamIds[0],
        ),
      ]),
    ).toEqual([
      [200, 200, 200, 200],
      [200, 200, 200, 200],
    ]);
    await waitForManagedWriterSignalRows(admin, markerDatabases, [
      ['own-a', 'rotated-a'],
      ['own-b', 'unaffected-b'],
      [],
    ]);
  }, 180_000);
});
