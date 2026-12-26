#!/usr/bin/env node
// Opt-in proof against disposable loopback services; never seeds an existing stack.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  createManagedProofEnvironment,
  waitFor,
  startProofProcess,
  stop,
  writeManagedProofDiagnostic,
} from './managed-team-proof-runtime.mjs';
import { collectorWriterProof } from './managed-team-collector-proof.mjs';
import {
  verifyManagedWorkerCrash,
  verifyManagedLockRecovery,
} from './managed-team-crash-proof.mjs';
import {
  createProductSearch,
  verifyManagedAudit,
  verifyReaderIsolation,
} from './managed-team-product-proof.mjs';

const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const host = process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_URL;
const mongoUrl = process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_MONGO;
const collector = process.env.CLICKSEC_COLLECTOR_BINARY;
assert.equal(process.env.CLICKSEC_MANAGED_PROVISIONING_PROOF_ISOLATED, '1');
for (const url of [host, mongoUrl])
  assert.ok(url && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname));
assert.ok(collector, 'Pinned Collector binary required');
const { directory, environment, registryFile, apiUrl } =
  await createManagedProofEnvironment({ root, host, mongoUrl });
Object.assign(process.env, environment);
const children = [];
const clients = [];
const start = (command, args, options) =>
  startProofProcess(children, environment, command, args, options);
const cli = args =>
  execute(
    process.execPath,
    [join(root, 'scripts/clicksec/managed-team.mjs'), ...args],
    { env: environment, timeout: 60_000 },
  );
const registry = async () => JSON.parse(await readFile(registryFile, 'utf8'));
const {
  createNativeClient,
} = require('@hyperdx/common-utils/dist/clickhouse/node');
const mongoose = require('mongoose');
const Team = require(join(root, 'packages/api/build/models/team.js')).default;
const User = require(join(root, 'packages/api/build/models/user.js')).default;
const PrivilegedAudit = require(
  join(root, 'packages/api/build/models/privilegedAudit.js'),
).default;
const Connection = require(
  join(root, 'packages/api/build/models/connection.js'),
).default;
const { Source } = require(join(root, 'packages/api/build/models/source.js'));
const { resolveMcpClickhouseClient } = require(
  join(root, 'packages/api/build/mcp/utils/managedClickhouseClient.js'),
);
const { getClicksecManagedWriterBinding } = require(
  join(root, 'packages/api/build/services/clicksecManagedWriterBinding.js'),
);
const { compileCollectorConfig } = require(
  join(root, 'packages/api/build/pipelines/compiler.js'),
);
const { attachManagedConfigContract } = require(
  join(root, 'packages/api/build/pipelines/managedConfigContract.js'),
);
const flags = {
  isAllInOneImage: false,
  isLocalAppMode: false,
  isDev: false,
  ingestionApiKey: '',
  isPromqlEnabled: false,
  enableDatadogReceiver: false,
};
let api;
try {
  await mongoose.connect(environment.MONGO_URI);
  api = start(process.execPath, [join(root, 'packages/api/build/index.js')]);
  await waitFor(
    async () => (await fetch(`${apiUrl}/health`)).ok,
    'API startup failed',
  );
  const password = 'ClicksecProof#20261006';
  const registration = await fetch(`${apiUrl}/register/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'managed-proof@example.invalid',
      password,
      confirmPassword: password,
    }),
  });
  assert.equal(
    registration.status,
    200,
    `Normal registration must succeed: ${await registration.clone().text()}`,
  );
  const cookie = registration.headers.get('set-cookie').split(';')[0];
  const first = (await registry()).teams[0];
  assert.equal(
    first.active.generation,
    1,
    'Registration must provision an active generation',
  );
  assert.equal(await Source.countDocuments({ team: first.teamId }), 4);
  const connection = await Connection.findById(first.connectionId)
    .select('+password')
    .lean();
  assert.equal(connection.password, '');
  assert.equal(connection.username, 'managed');
  assert.equal(connection.platformProvisioned, true);
  await verifyManagedAudit(PrivilegedAudit, first);
  const registeredTeam = await Team.findById(first.teamId).lean();
  const team = {
    id: first.teamId,
    apiKey: registeredTeam.apiKey,
    collectorAuthenticationEnforced:
      registeredTeam.collectorAuthenticationEnforced,
  };
  const productSearch = await createProductSearch({
    apiUrl,
    first,
    User,
    cookie,
  });
  const secondTeam = await Team.create({
    name: 'Disposable foreign managed team',
    collectorAuthenticationEnforced: true,
  });
  await cli(['provision', secondTeam.id]);
  const second = (await registry()).teams.find(
    value => value.teamId === secondTeam.id,
  );
  const proxy = query =>
    fetch(`${apiUrl}/clickhouse-proxy`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'text/plain',
        'x-hyperdx-connection-id': first.connectionId,
        'x-clickhouse-user': 'default',
        'x-clickhouse-key': 'caller-override-must-fail',
      },
      body: query,
    });
  assert.equal((await proxy('SELECT 1')).status, 200);
  assert.ok(
    (await proxy(`SELECT * FROM ${second.database}.otel_logs`)).status >= 400,
  );
  const resolveReader = () =>
    resolveMcpClickhouseClient({
      teamId: first.teamId,
      connectionId: first.connectionId,
      sourceDatabase: first.database,
      requestTimeout: 5_000,
    });
  const initialMcp = await resolveReader();
  assert.equal(initialMcp.ok, true);
  clients.push(initialMcp.client);
  await verifyReaderIsolation(
    initialMcp.client,
    first.database,
    second.database,
  );
  await collectorWriterProof({
    generation: 1,
    first,
    getClicksecManagedWriterBinding,
    compileCollectorConfig,
    attachManagedConfigContract,
    team,
    root,
    productSearch,
    flags,
    directory,
    collector,
    start,
    registry,
    createNativeClient,
    clients,
  });
  await assert.rejects(cli(['rotate', first.teamId, '1']));
  await cli([
    'rotate',
    first.teamId,
    '1',
    'Routine managed credential rotation',
  ]);
  const rotated = (await registry()).teams.find(
    value => value.teamId === first.teamId,
  );
  assert.equal(rotated.active.generation, 2);
  assert.equal(rotated.retired[0].revoked, true);
  await verifyManagedAudit(PrivilegedAudit, rotated);
  assert.equal(
    (await proxy('SELECT 1')).status,
    200,
    'Running API must resolve freshly published reader',
  );
  await assert.rejects(
    initialMcp.client.query({ query: 'SELECT 1', format: 'JSONEachRow' }),
    /Authentication failed|not allowed|AUTHENTICATION_FAILED/i,
  );
  const rotatedMcp = await resolveReader();
  assert.equal(rotatedMcp.ok, true);
  clients.push(rotatedMcp.client);
  await (
    await rotatedMcp.client.query({ query: 'SELECT 1', format: 'JSONEachRow' })
  ).json();
  for (const principal of [first.active.reader, first.active.writer]) {
    const retired = createNativeClient({
      url: host,
      ...principal,
      log: { level: 127 },
    });
    clients.push(retired);
    await assert.rejects(
      retired.query({ query: 'SELECT 1' }),
      /Authentication failed|not allowed|AUTHENTICATION_FAILED/i,
    );
  }
  await collectorWriterProof({
    generation: 2,
    first,
    getClicksecManagedWriterBinding,
    compileCollectorConfig,
    attachManagedConfigContract,
    team,
    root,
    productSearch,
    flags,
    directory,
    collector,
    start,
    registry,
    createNativeClient,
    clients,
  });
  const recovered = await verifyManagedLockRecovery({
    Team,
    start,
    cli,
    registryFile,
    registry,
    root,
  });
  const crashTeam = await Team.create({
    name: 'Disposable interrupted intent team',
    collectorAuthenticationEnforced: true,
  });
  await verifyManagedWorkerCrash({
    environment,
    directory,
    root,
    teamId: crashTeam.id,
    start,
    PrivilegedAudit,
  });
  await stop(api.child);
  const restarted = start(process.execPath, [
    join(root, 'packages/api/build/index.js'),
  ]);
  await waitFor(
    async () => (await fetch(`${apiUrl}/health`)).ok,
    'API restart recovery failed',
  );
  assert.deepEqual(
    (await registry()).teams.map(value => value.active),
    recovered.teams.map(value => value.active),
  );
  for (const tenant of recovered.teams)
    for (const principal of [tenant.active.reader, tenant.active.writer])
      assert.ok(
        !api.output().includes(principal.password) &&
          !restarted.output().includes(principal.password),
      );
  process.stdout.write(
    'PASS normal registration, private metadata, authenticated log/trace product search, API/MCP/Collector credential rotation, real stamped three-signal baseline, durable audit recovery, OS crash lock recovery and restart idempotence.\n',
  );
} catch (error) {
  await writeManagedProofDiagnostic(api, registry);
  throw error;
} finally {
  await Promise.all(children.map(stop));
  await Promise.all(clients.map(client => client.close()));
  await mongoose.disconnect();
  await rm(directory, { recursive: true, force: true });
}
