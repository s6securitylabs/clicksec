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
import { rawQuery } from '@/opamp/__tests__/managedWriterBindingIntFixture';
import {
  dropManagedWriterAccounts,
  type ManagedWriterAccount,
  type ManagedWriterCollector,
  managedWriterCollectorImage,
  probeManagedWriterOtlp,
  provisionManagedWriterAccounts,
  readManagedWriterCollectorChildPid,
  readManagedWriterLogBodies,
  startManagedWriterCollector,
  stopManagedWriterCollector,
  writeManagedWriterBindings,
} from '@/opamp/__tests__/managedWriterCollectorFixture';
import {
  otlpLog,
  postOtlp,
  waitFor,
} from '@/routers/api/__tests__/pipelineLifecycleE3TestHelpers';

const enabled = process.env.CLICKSEC_MANAGED_WRITER_COLLECTOR === '1';
const liveDescribe = enabled ? describe : describe.skip;
if (enabled) jest.retryTimes(0);

liveDescribe('managed writer applied by a physical Collector', () => {
  jest.setTimeout(180_000);
  const server = getServer();
  const suffix = `${process.pid}_${Date.now()}`;
  const uidA = Buffer.from('73000000000000000000000000000001', 'hex');
  const uidB = Buffer.from('74000000000000000000000000000002', 'hex');
  const writers: [ManagedWriterAccount, ManagedWriterAccount] = [
    {
      database: `clicksec_native_a_${suffix}`,
      username: `clicksec_native_a_${suffix}`,
      password: randomBytes(16).toString('hex'),
    },
    {
      database: `clicksec_native_b_${suffix}`,
      username: `clicksec_native_b_${suffix}`,
      password: randomBytes(16).toString('hex'),
    },
  ];
  const rotatedPassword = randomBytes(16).toString('hex');
  const collectors: ManagedWriterCollector[] = [];
  let bindingRoot = '';
  let bindingFile = '';
  let scratch = '';
  let admin: ReturnType<typeof createNativeClient>;
  let adminStarted = false;
  let teamAId = '';
  let teamBId = '';

  const writeBindings = (includeFirst: boolean, passwordFirst?: string) =>
    writeManagedWriterBindings({
      bindingFile,
      bindingRoot,
      includeFirst,
      passwordFirst,
      teamIds: [teamAId, teamBId],
      writers,
    });

  beforeAll(async () => {
    bindingRoot = await mkdtemp(join(tmpdir(), 'clicksec-writer-bindings-'));
    bindingFile = join(bindingRoot, 'bindings.json');
    process.env.CLICKSEC_MANAGED_WRITER_ENABLED = 'true';
    process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE = bindingFile;
    await server.start();
    await AgentModel.init();
    scratch = await mkdtemp(join(tmpdir(), 'clicksec-writer-collector-'));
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
    await Promise.all(collectors.map(stopManagedWriterCollector));
    if (adminStarted) {
      await dropManagedWriterAccounts(admin, writers);
      await admin.close();
    }
    await server.clearDBs();
    await server.stop();
    await rm(bindingRoot, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  });

  it('routes by enrolled team, refuses cross-team access, and recovers rotation', async () => {
    const { team: teamA } = await getLoggedInAgent(server);
    await Team.findByIdAndUpdate(teamA._id, {
      collectorAuthenticationEnforced: true,
    });
    const teamB = await Team.create({
      name: 'Managed Native Writer Team B',
      collectorAuthenticationEnforced: true,
    });
    teamAId = teamA._id.toString();
    teamBId = teamB._id.toString();

    await waitFor('default log schema', async () => {
      const result = await admin.query({
        query:
          "SELECT count() AS count FROM system.tables WHERE database = 'default' AND name = 'otel_logs'",
        format: 'JSONEachRow',
      });
      const rows = await result.json<{ count: string }>();
      return Number(rows[0]?.count) === 1 ? true : undefined;
    });
    await provisionManagedWriterAccounts(admin, writers);

    await writeBindings(false);
    const [credentialA, credentialB] = await Promise.all([
      createEnrollmentCredential(teamA._id, uidA, 'gateway'),
      createEnrollmentCredential(teamB._id, uidB, 'gateway'),
    ]);
    const { image, network } = await managedWriterCollectorImage();
    const collectorA = await startManagedWriterCollector({
      credential: credentialA,
      image,
      instanceUid: uidA,
      name: `clicksec-native-writer-a-${process.pid}`,
      network,
      scratch,
    });
    collectors.push(collectorA);
    const firstUnmappedReport = await waitFor(
      'first unmapped agent report without an offer',
      async () => {
        const agent = await AgentModel.findOne({
          team: teamA._id,
          instanceUid: uidA.toString('hex'),
          offeredHash: { $exists: false },
        }).lean();
        return agent ?? undefined;
      },
    );
    await waitFor(
      'repeated unmapped agent report without an offer',
      async () => {
        const agent = await AgentModel.findOne({
          team: teamA._id,
          instanceUid: uidA.toString('hex'),
          offeredHash: { $exists: false },
        }).lean();
        return agent != null &&
          (agent.sequenceNum > firstUnmappedReport.sequenceNum ||
            agent.lastSeen > firstUnmappedReport.lastSeen)
          ? true
          : undefined;
      },
    );
    let refusedWithoutOffer = 0;
    await waitFor('stable unmapped OTLP refusal', async () => {
      const response = await probeManagedWriterOtlp(
        collectorA.port,
        teamA.apiKey,
        otlpLog('blocked', 'a'),
      );
      refusedWithoutOffer = response.accepted ? 0 : refusedWithoutOffer + 1;
      return refusedWithoutOffer >= 3 ? true : undefined;
    });

    await writeBindings(true);
    const collectorB = await startManagedWriterCollector({
      credential: credentialB,
      image,
      instanceUid: uidB,
      name: `clicksec-native-writer-b-${process.pid}`,
      network,
      scratch,
    });
    collectors.push(collectorB);
    const appliedA = await waitFor(
      'two managed writer configs applied',
      async () => {
        const agents = await AgentModel.find({
          team: { $in: [teamA._id, teamB._id] },
          remoteConfigStatus: { $ne: null },
        }).lean();
        if (
          agents.length !== 2 ||
          agents.some(
            agent =>
              agent.offeredHash == null ||
              agent.remoteConfigStatus?.status !== 'APPLIED' ||
              agent.remoteConfigStatus.lastRemoteConfigHash !==
                agent.offeredHash,
          )
        )
          return undefined;
        return agents.find(agent => agent.team.toString() === teamAId);
      },
    );
    const appliedHash = appliedA?.offeredHash;
    expect(appliedHash).toMatch(/^[a-f0-9]{64}$/u);
    const initialCollectorPid = await waitFor(
      'initial team-A Collector child',
      () => readManagedWriterCollectorChildPid(collectorA.name),
    );

    await waitFor('cross-team keys refused by applied receivers', async () => {
      const responses = await Promise.all([
        probeManagedWriterOtlp(
          collectorA.port,
          teamB.apiKey,
          otlpLog('wrong-key-a', 'b'),
        ),
        probeManagedWriterOtlp(
          collectorB.port,
          teamA.apiKey,
          otlpLog('wrong-key-b', 'a'),
        ),
      ]);
      return responses.every(response => response.status === 401)
        ? true
        : undefined;
    });
    expect(
      await Promise.all(
        writers.map(writer =>
          readManagedWriterLogBodies(admin, writer.database),
        ),
      ),
    ).toEqual([[], []]);
    const ownA = otlpLog('native-own-a', 'source-a');
    ownA.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.push({
      key: 'clicksec.team_id',
      value: { stringValue: teamBId },
    });
    const ownB = otlpLog('native-own-b', 'source-b');
    ownB.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.push({
      key: 'clicksec.team_id',
      value: { stringValue: teamAId },
    });
    for (const [collector, team, payload] of [
      [collectorA, teamA, ownA],
      [collectorB, teamB, ownB],
    ] as const) {
      const response = await postOtlp(collector.port, team.apiKey, payload);
      expect(response.status).toBe(200);
    }

    await waitFor('team-specific native inserts', async () => {
      const rows = await Promise.all(
        writers.map(writer =>
          readManagedWriterLogBodies(admin, writer.database),
        ),
      );
      return rows[0].length === 1 && rows[1].length === 1 ? true : undefined;
    });
    expect(
      await Promise.all(
        writers.map(writer =>
          readManagedWriterLogBodies(admin, writer.database),
        ),
      ),
    ).toEqual([[{ Body: 'native-own-a' }], [{ Body: 'native-own-b' }]]);

    for (const sql of [
      `INSERT INTO ${writers[1].database}.otel_logs (Body) VALUES ('foreign')`,
      `SELECT Body FROM ${writers[0].database}.otel_logs`,
      `CREATE TABLE ${writers[0].database}.forbidden (x UInt8) ENGINE = Memory`,
    ]) {
      const denied = await rawQuery(
        writers[0].username,
        writers[0].password,
        sql,
      );
      expect(denied.status).toBeGreaterThanOrEqual(400);
      expect(denied.body).toMatch(/Code: 497\b/u);
    }

    await admin.command({
      query: `ALTER USER ${writers[0].username} IDENTIFIED WITH plaintext_password BY '${rotatedPassword}'`,
    });
    const stale = await rawQuery(
      writers[0].username,
      writers[0].password,
      `INSERT INTO ${writers[0].database}.otel_logs (Body) VALUES ('stale')`,
    );
    expect(stale.body).toMatch(/Code: 516\b/u);
    await writeBindings(true, rotatedPassword);
    const rotatedOffer = await waitFor(
      'changed managed writer offer',
      async () => {
        const agent = await AgentModel.findOne({
          team: teamA._id,
          instanceUid: uidA.toString('hex'),
          offeredHash: { $ne: appliedHash },
        }).lean();
        return agent ?? undefined;
      },
    );
    const rotatedHash = rotatedOffer.offeredHash;
    expect(rotatedHash).toMatch(/^[a-f0-9]{64}$/u);
    await waitFor('rotated managed writer hash applied', async () => {
      const agent = await AgentModel.findOne({
        team: teamA._id,
        instanceUid: uidA.toString('hex'),
        offeredHash: rotatedHash,
        'remoteConfigStatus.status': 'APPLIED',
        'remoteConfigStatus.lastRemoteConfigHash': rotatedHash,
      }).lean();
      return agent ?? undefined;
    });
    await waitFor('team-A Collector child restarted', async () => {
      const pid = await readManagedWriterCollectorChildPid(collectorA.name);
      return pid != null && pid !== initialCollectorPid ? pid : undefined;
    });
    let rotatedRefusals = 0;
    await waitFor('rotated receiver stable foreign-key refusal', async () => {
      const response = await probeManagedWriterOtlp(
        collectorA.port,
        teamB.apiKey,
        otlpLog(`wrong-key-after-rotation-${rotatedRefusals + 1}`, 'b'),
      );
      rotatedRefusals = response.status === 401 ? rotatedRefusals + 1 : 0;
      return rotatedRefusals >= 3 ? true : undefined;
    });
    const recovered = await postOtlp(
      collectorA.port,
      teamA.apiKey,
      otlpLog('native-rotated-a', 'source-a'),
    );
    expect(recovered.status).toBe(200);
    await waitFor('rotated native insert', async () =>
      (await readManagedWriterLogBodies(admin, writers[0].database)).some(
        row => row.Body === 'native-rotated-a',
      )
        ? true
        : undefined,
    );
    expect(
      await Promise.all(
        writers.map(writer =>
          readManagedWriterLogBodies(admin, writer.database),
        ),
      ),
    ).toEqual([
      [{ Body: 'native-own-a' }, { Body: 'native-rotated-a' }],
      [{ Body: 'native-own-b' }],
    ]);

    const persistedAgents = await AgentModel.find({}).lean();
    expect(persistedAgents).toHaveLength(2);
    const serializedAgents = JSON.stringify(persistedAgents);
    expect(serializedAgents).not.toContain(writers[0].password);
    expect(serializedAgents).not.toContain(rotatedPassword);
    expect(serializedAgents).not.toContain(writers[1].password);
  }, 180_000);
});
