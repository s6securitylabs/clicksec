import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import * as config from '@/config';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import Team from '@/models/team';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';
import {
  postHeartbeat,
  rawQuery,
  remoteConfig,
} from '@/opamp/__tests__/managedWriterBindingIntFixture';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const loopback = ['localhost', '127.0.0.1'].includes(
  new URL(config.CLICKHOUSE_HOST).hostname,
);
if (!loopback) {
  throw new Error(
    'Managed writer proof requires a disposable loopback fixture',
  );
}

describe('managed OpAMP writer binding physical boundary', () => {
  jest.setTimeout(60_000);
  jest.retryTimes(0);
  const server = getServer();
  const suffix = `${process.pid}_${Date.now()}`;
  const directory = mkdtempSync(join('/tmp', 'clicksec-managed-writer-int-'));
  const bindingFile = join(directory, 'bindings.json');
  const endpoint = 'tcp://ch-server:9000?dial_timeout=10s';
  const writerA = {
    database: `clicksec_writer_a_${suffix}`,
    username: `clicksec_writer_a_${suffix}`,
    password: randomBytes(16).toString('hex'),
    marker: 'own-0',
  };
  const writerB = {
    database: `clicksec_writer_b_${suffix}`,
    username: `clicksec_writer_b_${suffix}`,
    password: randomBytes(16).toString('hex'),
    marker: 'own-1',
  };
  const writers = [writerA, writerB];
  const rotatedPassword = randomBytes(16).toString('hex');
  const uidA = Buffer.from('71000000000000000000000000000001', 'hex');
  const uidB = Buffer.from('72000000000000000000000000000002', 'hex');
  let admin: ReturnType<typeof createNativeClient>;
  let adminStarted = false;
  let teamAId = '';
  let teamBId = '';

  const writeBindings = (firstPassword = writerA.password) =>
    writeConfinedFile(
      directory,
      bindingFile,
      JSON.stringify({
        version: 1,
        teams: [
          {
            teamId: teamAId,
            database: writerA.database,
            endpoint,
            username: writerA.username,
            password: firstPassword,
          },
          {
            teamId: teamBId,
            database: writerB.database,
            endpoint,
            username: writerB.username,
            password: writerB.password,
          },
        ],
      }),
    );

  beforeAll(async () => {
    process.env.CLICKSEC_MANAGED_WRITER_ENABLED = 'true';
    process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE = bindingFile;
    await server.start();
    await AgentModel.init();
    admin = createNativeClient({
      url: config.CLICKHOUSE_HOST,
      // The disposable CI server explicitly enables access management for its
      // empty-password local default account. Product requests never use it.
      username: 'default',
      password: '',
    });
    adminStarted = true;
    for (const writer of writers) {
      await admin.command({ query: `CREATE DATABASE ${writer.database}` });
      await admin.command({
        query: `CREATE TABLE ${writer.database}.events (Marker String) ENGINE = MergeTree ORDER BY Marker`,
      });
      await admin.command({
        query: `CREATE USER ${writer.username} IDENTIFIED WITH plaintext_password BY '${writer.password}'`,
      });
      await admin.command({
        query: `GRANT INSERT ON ${writer.database}.events TO ${writer.username}`,
      });
    }
  });

  afterAll(async () => {
    delete process.env.CLICKSEC_MANAGED_WRITER_ENABLED;
    delete process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE;
    if (adminStarted) {
      for (const writer of writers) {
        await admin.command({
          query: `DROP USER IF EXISTS ${writer.username}`,
        });
      }
      for (const writer of writers) {
        await admin.command({
          query: `DROP DATABASE IF EXISTS ${writer.database} SYNC`,
        });
      }
      await admin.close();
    }
    await server.clearDBs();
    await server.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  it('binds two authenticated teams to distinct insert-only databases and recovers rotation', async () => {
    const { team: teamA } = await getLoggedInAgent(server);
    await Team.findByIdAndUpdate(teamA._id, {
      collectorAuthenticationEnforced: true,
    });
    const teamB = await Team.create({
      name: 'Managed Writer Team B',
      collectorAuthenticationEnforced: true,
    });
    teamAId = teamA._id.toString();
    teamBId = teamB._id.toString();
    await writeBindings();
    const [credentialA, credentialB] = await Promise.all([
      createEnrollmentCredential(teamA._id, uidA, 'gateway'),
      createEnrollmentCredential(teamB._id, uidB, 'gateway'),
    ]);

    const [configA, configB] = await Promise.all([
      postHeartbeat(server, uidA, credentialA, 200).then(response =>
        remoteConfig(response.body),
      ),
      postHeartbeat(server, uidB, credentialB, 200).then(response =>
        remoteConfig(response.body),
      ),
    ]);
    for (const { offered, own, foreign } of [
      { offered: configA, own: writerA, foreign: writerB },
      { offered: configB, own: writerB, foreign: writerA },
    ]) {
      const exporters = new Map(Object.entries(offered.exporters));
      for (const exporter of ['clickhouse', 'clickhouse/rrweb']) {
        expect(exporters.get(exporter)).toMatchObject({
          endpoint,
          database: own.database,
          username: own.username,
          password: own.password,
        });
      }
      expect(JSON.stringify(offered)).not.toContain(foreign.password);
    }
    const persistedAgents = await AgentModel.find({}).lean();
    expect(persistedAgents).toHaveLength(2);
    const persistedAgentJson = JSON.stringify(persistedAgents);
    expect(persistedAgentJson).not.toContain(writerA.password);
    expect(persistedAgentJson).not.toContain(writerB.password);

    for (const { own, foreign } of [
      { own: writerA, foreign: writerB },
      { own: writerB, foreign: writerA },
    ]) {
      const ownInsert = await rawQuery(
        own.username,
        own.password,
        `INSERT INTO ${own.database}.events VALUES ('${own.marker}')`,
      );
      expect(ownInsert.status).toBe(200);
      for (const sql of [
        `INSERT INTO ${foreign.database}.events VALUES ('foreign')`,
        `SELECT * FROM ${own.database}.events`,
        `CREATE TABLE ${own.database}.forbidden (x UInt8) ENGINE = Memory`,
      ]) {
        const denied = await rawQuery(own.username, own.password, sql);
        expect(denied.status).toBeGreaterThanOrEqual(400);
        expect(denied.body).toMatch(/Code: 497\b/);
      }
    }

    rmSync(bindingFile);
    await postHeartbeat(server, uidA, teamA.apiKey, 500);
    await admin.command({
      query: `ALTER USER ${writerA.username} IDENTIFIED WITH plaintext_password BY '${rotatedPassword}'`,
    });
    const stale = await rawQuery(
      writerA.username,
      writerA.password,
      `INSERT INTO ${writerA.database}.events VALUES ('stale')`,
    );
    expect(stale.status).toBeGreaterThanOrEqual(400);
    expect(stale.body).toMatch(/Code: 516\b/);

    await writeBindings(rotatedPassword);
    const recovered = remoteConfig(
      (await postHeartbeat(server, uidA, teamA.apiKey, 200)).body,
    );
    expect(recovered.exporters.clickhouse).toMatchObject({
      database: writerA.database,
      username: writerA.username,
      password: rotatedPassword,
    });
    const rotatedInsert = await rawQuery(
      writerA.username,
      rotatedPassword,
      `INSERT INTO ${writerA.database}.events VALUES ('rotated')`,
    );
    expect(rotatedInsert.status).toBe(200);

    const readMarkers = (database: string) =>
      admin
        .query({
          query: `SELECT Marker FROM ${database}.events ORDER BY Marker`,
          format: 'JSONEachRow',
        })
        .then(result => result.json<{ Marker: string }>());
    const counts = await Promise.all([
      readMarkers(writerA.database),
      readMarkers(writerB.database),
    ]);
    expect(counts).toEqual([
      [{ Marker: 'own-0' }, { Marker: 'rotated' }],
      [{ Marker: 'own-1' }],
    ]);
  });
});
