import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { MongoClient, ObjectId } from 'mongodb';

import {
  assertPrivilegeDenied,
  clickHouseCode,
} from './clicksec-tenant-negative-probes.mjs';

/* eslint-disable security/detect-object-injection, security/detect-non-literal-fs-filename */

const { fetch } = globalThis;
const execFileAsync = promisify(execFile);
const chUrl = process.env.CLICKSEC_TENANT_BOUNDARY_URL;
const mongoUri = process.env.CLICKSEC_TENANT_PROOF_MONGO_URI;
const bindingFile = process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE;
const adminPassword = process.env.CLICKSEC_TENANT_PROOF_CH_ADMIN_PASSWORD;
if (process.env.CLICKSEC_TENANT_PROOF_ISOLATED !== '1') {
  throw new Error('Explicit disposable fixture required');
}
for (const endpoint of [chUrl, mongoUri]) {
  if (
    !endpoint ||
    !['localhost', '127.0.0.1'].includes(new URL(endpoint).hostname)
  ) {
    throw new Error('All fixture endpoints must be loopback');
  }
}
if (
  new URL(mongoUri).pathname !== '/hyperdx-test' ||
  !bindingFile ||
  !adminPassword
) {
  throw new Error('Disposable Mongo database and binding file required');
}
const bindingDirectory = dirname(bindingFile);
const bindingParent = lstatSync(bindingDirectory);
if (
  dirname(bindingDirectory) !== '/tmp' ||
  !basename(bindingDirectory).startsWith('clicksec-managed-alert-proof-') ||
  basename(bindingFile) !== 'clicksec-managed-alert-proof.json' ||
  !bindingParent.isDirectory() ||
  bindingParent.uid !== process.getuid() ||
  (bindingParent.mode & 0o077) !== 0 ||
  existsSync(bindingFile)
) {
  throw new Error('Proof requires a fresh private disposable binding path');
}

const nonce = `${process.pid}_${Date.now()}`;
const databases = [
  `clicksec_p3_alert_a_${nonce}`,
  `clicksec_p3_alert_b_${nonce}`,
];
const readers = [
  `clicksec_p3_alert_a_${nonce}`,
  `clicksec_p3_alert_b_${nonce}`,
];
const passwords = [
  randomBytes(16).toString('hex'),
  randomBytes(16).toString('hex'),
];
const teams = [new ObjectId(), new ObjectId()];
const boundConnections = [new ObjectId(), new ObjectId()];
const broadConnection = new ObjectId();
const mongo = new MongoClient(mongoUri);
const createdUsers = [];
const createdDatabases = [];
const taskEntry = fileURLToPath(
  new URL('../build/tasks/index.js', import.meta.url),
);
const apiRoot = fileURLToPath(new URL('../', import.meta.url));

const request = async (url, { method = 'GET', body, headers = {} } = {}) => {
  const response = await fetch(url, {
    method,
    body,
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, body: await response.text() };
};

const sql = (query, username = 'default', password = adminPassword) =>
  request(chUrl, {
    method: 'POST',
    body: query,
    headers: { 'X-ClickHouse-User': username, 'X-ClickHouse-Key': password },
  });

async function mustSql(query) {
  const result = await sql(query);
  assert.equal(
    result.status,
    200,
    `Fixture SQL failed with status ${result.status}, code ${clickHouseCode(result)}`,
  );
  return result.body;
}

let bindingCreated = false;
const writeBindings = bindings => {
  writeFileSync(bindingFile, JSON.stringify({ version: 1, teams: bindings }), {
    mode: 0o600,
    flag: bindingCreated ? 'w' : 'wx',
  });
  bindingCreated = true;
  chmodSync(bindingFile, 0o600);
};

let metadata;
const collections = () => ({
  alerts: metadata.collection('alerts'),
  dashboards: metadata.collection('dashboards'),
  histories: metadata.collection('alerthistories'),
  connections: metadata.collection('connections'),
  sources: metadata.collection('sources'),
  webhooks: metadata.collection('webhooks'),
});

async function clearAlertFixtures() {
  const db = collections();
  const existing = await db.alerts
    .find({ team: { $in: teams } }, { projection: { _id: 1 } })
    .toArray();
  await Promise.all([
    db.histories.deleteMany({ alert: { $in: existing.map(item => item._id) } }),
    db.alerts.deleteMany({ team: { $in: teams } }),
    db.dashboards.deleteMany({ team: { $in: teams } }),
    db.sources.deleteMany({ team: { $in: teams } }),
  ]);
}

async function createRawAlert(
  teamIndex,
  {
    connectionId = boundConnections[teamIndex],
    sqlTemplate = 'SELECT count() AS cnt FROM otel_logs',
    sourceDatabase,
  } = {},
) {
  const db = collections();
  const dashboardId = new ObjectId();
  const alertId = new ObjectId();
  const tileId = `proof-tile-${alertId}`;
  let sourceId;
  if (sourceDatabase != null) {
    sourceId = new ObjectId();
    await db.sources.insertOne({
      _id: sourceId,
      team: teams[teamIndex],
      name: `Proof source ${alertId}`,
      kind: 'log',
      connection: connectionId,
      from: { databaseName: sourceDatabase, tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      bodyExpression: 'Marker',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  await db.dashboards.insertOne({
    _id: dashboardId,
    team: teams[teamIndex],
    name: `Proof dashboard ${alertId}`,
    tiles: [
      {
        id: tileId,
        x: 0,
        y: 0,
        w: 6,
        h: 4,
        config: {
          configType: 'sql',
          displayType: 'number',
          sqlTemplate,
          connection: connectionId.toString(),
          ...(sourceId ? { source: sourceId.toString() } : {}),
        },
      },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.alerts.insertOne({
    _id: alertId,
    team: teams[teamIndex],
    source: 'tile',
    state: 'OK',
    channel: { type: null },
    interval: '1m',
    threshold: 0,
    thresholdType: 'above',
    dashboard: dashboardId,
    tileId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return alertId;
}

async function runTask(label) {
  assert.ok(existsSync(taskEntry), 'Built alert task entrypoint is required');
  const result = await execFileAsync(
    process.execPath,
    [taskEntry, 'check-alerts'],
    {
      cwd: apiRoot,
      env: {
        ...process.env,
        APP_TYPE: 'scheduled-task',
        CLICKHOUSE_HOST: chUrl,
        CLICKHOUSE_PASSWORD: adminPassword,
        CLICKHOUSE_USER: 'default',
        CLICKSEC_MANAGED_READ_BINDINGS_FILE: bindingFile,
        CLICKSEC_MANAGED_READ_ENABLED: 'true',
        FRONTEND_URL: 'http://127.0.0.1',
        HYPERDX_LOG_LEVEL: 'error',
        MONGO_URI: mongoUri,
        NODE_ENV: 'test',
        RUN_SCHEDULED_TASKS_EXTERNALLY: 'true',
        USAGE_STATS_ENABLED: 'false',
      },
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000,
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  for (const password of passwords) assert.ok(!output.includes(password));
  console.log(`built scheduled task ${label}: exit 0`);
}

async function assertNormalHistory(alertId) {
  const db = collections();
  const alert = await db.alerts.findOne({ _id: alertId });
  const histories = await db.histories.find({ alert: alertId }).toArray();
  assert.equal(alert?.state, 'ALERT');
  assert.equal(alert?.executionErrors?.length ?? 0, 0);
  assert.ok(histories.some(history => history.state === 'ALERT'));
  assert.ok(histories.every(history => history.state !== 'ERROR'));
}

async function assertBatchRefused(alertId) {
  const db = collections();
  const alert = await db.alerts.findOne({ _id: alertId });
  assert.equal(alert?.state, 'OK');
  assert.equal(alert?.executionErrors?.length ?? 0, 0);
  assert.equal(await db.histories.countDocuments({ alert: alertId }), 0);
}

let proofError;
const cleanupErrors = [];
try {
  await mongo.connect();
  metadata = mongo.db('hyperdx-test');
  for (const name of [
    'alerts',
    'alerthistories',
    'connections',
    'dashboards',
    'sources',
    'webhooks',
  ]) {
    assert.equal(
      await metadata.collection(name).countDocuments(),
      0,
      `Proof requires an empty disposable ${name} collection`,
    );
  }

  for (let i = 0; i < 2; i++) {
    await mustSql(`CREATE DATABASE ${databases[i]}`);
    createdDatabases.push(databases[i]);
    await mustSql(
      `CREATE USER ${readers[i]} IDENTIFIED WITH plaintext_password BY '${passwords[i]}'`,
    );
    createdUsers.push(readers[i]);
    await mustSql(
      `CREATE TABLE ${databases[i]}.otel_logs (Timestamp DateTime64(3), Marker String) ENGINE = MergeTree ORDER BY Timestamp`,
    );
    await mustSql(
      `INSERT INTO ${databases[i]}.otel_logs VALUES (now64(3), 'owner-${i}')`,
    );
    await mustSql(`GRANT SELECT ON ${databases[i]}.* TO ${readers[i]}`);
  }

  const db = collections();
  await db.connections.insertMany([
    ...[0, 1].map(i => ({
      _id: boundConnections[i],
      team: teams[i],
      name: `Client-edited bound ${i}`,
      host: 'http://127.0.0.1:1',
      username: 'default',
      password: 'client-controlled-secret',
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    {
      _id: broadConnection,
      team: teams[0],
      name: 'Unbound broad connection',
      host: chUrl,
      username: 'default',
      password: adminPassword,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]);
  const bindings = [0, 1].map(i => ({
    teamId: teams[i].toString(),
    connectionId: boundConnections[i].toString(),
    database: databases[i],
    host: chUrl,
    username: readers[i],
    password: passwords[i],
  }));
  writeBindings(bindings);

  const directForeign = await sql(
    `SELECT Marker FROM ${databases[1]}.otel_logs`,
    readers[0],
    passwords[0],
  );
  assertPrivilegeDenied(directForeign, 'owner-1');

  const positiveA = await createRawAlert(0, {
    sourceDatabase: databases[0],
  });
  const positiveB = await createRawAlert(1);
  await runTask('own Source-backed and Source-free reads');
  await assertNormalHistory(positiveA);
  await assertNormalHistory(positiveB);
  assert.equal(await db.webhooks.countDocuments(), 0);
  console.log(
    'managed alerts positive: both teams persisted own ALERT history; edited Connection credentials ignored; null channels created no webhooks',
  );

  await clearAlertFixtures();
  const foreignSqlAlert = await createRawAlert(0, {
    sqlTemplate: `SELECT count() AS cnt FROM ${databases[1]}.otel_logs`,
  });
  await runTask('foreign qualified SQL denial');
  const foreignAlert = await db.alerts.findOne({ _id: foreignSqlAlert });
  const foreignHistories = await db.histories
    .find({ alert: foreignSqlAlert })
    .toArray();
  assert.equal(foreignAlert?.state, 'OK');
  assert.ok((foreignAlert?.executionErrors?.length ?? 0) > 0);
  assert.ok(foreignHistories.length > 0);
  assert.ok(foreignHistories.every(history => history.state === 'ERROR'));
  assert.match(
    JSON.stringify({
      alertErrors: foreignAlert?.executionErrors,
      historyErrors: foreignHistories.map(history => history.errors),
    }),
    /497|not enough privileges|access_denied/i,
  );

  await clearAlertFixtures();
  const staleSourceAlert = await createRawAlert(0, {
    sourceDatabase: databases[1],
  });
  await runTask('stale foreign-database Source refusal');
  await assertBatchRefused(staleSourceAlert);

  await clearAlertFixtures();
  const broadAlert = await createRawAlert(0, {
    connectionId: broadConnection,
  });
  await runTask('unbound Connection refusal');
  await assertBatchRefused(broadAlert);
  console.log(
    'managed alerts negative: foreign SQL produced only ERROR evidence; stale Source and unbound Connection produced no evaluation history',
  );

  await clearAlertFixtures();
  const absentBindingAlert = await createRawAlert(0);
  writeBindings([bindings[1]]);
  await runTask('missing binding refusal');
  await assertBatchRefused(absentBindingAlert);
  writeBindings(bindings);
  await runTask('restored binding recovery');
  await assertNormalHistory(absentBindingAlert);

  await clearAlertFixtures();
  const staleCredentialAlert = await createRawAlert(0);
  const rotated = randomBytes(16).toString('hex');
  await mustSql(
    `ALTER USER ${readers[0]} IDENTIFIED WITH plaintext_password BY '${rotated}'`,
  );
  await runTask('stale credential failure');
  const staleCredential = await db.alerts.findOne({
    _id: staleCredentialAlert,
  });
  assert.equal(staleCredential?.state, 'OK');
  assert.ok((staleCredential?.executionErrors?.length ?? 0) > 0);
  assert.ok(
    await db.histories.findOne({
      alert: staleCredentialAlert,
      state: 'ERROR',
    }),
  );
  bindings[0].password = rotated;
  passwords[0] = rotated;
  writeBindings(bindings);
  await runTask('rotated credential recovery');
  const recovered = await db.alerts.findOne({ _id: staleCredentialAlert });
  assert.equal(recovered?.state, 'ALERT');
  assert.equal(recovered?.executionErrors?.length ?? 0, 0);
  assert.ok(
    await db.histories.findOne({
      alert: staleCredentialAlert,
      state: 'ALERT',
    }),
  );
  console.log(
    'managed alerts recovery: missing mapping refused then recovered; stale reader recorded ERROR then private binding rotation recovered a later invocation',
  );
} catch (error) {
  proofError = error;
} finally {
  try {
    if (metadata) {
      await clearAlertFixtures();
      const db = collections();
      await db.connections.deleteMany({ team: { $in: teams } });
      await db.webhooks.deleteMany({ team: { $in: teams } });
    }
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (bindingCreated) rmSync(bindingFile, { force: true });
  for (const user of createdUsers) {
    try {
      await mustSql(`DROP USER IF EXISTS ${user}`);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  for (const database of createdDatabases) {
    try {
      await mustSql(`DROP DATABASE IF EXISTS ${database} SYNC`);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  try {
    await mongo.close();
  } catch (error) {
    cleanupErrors.push(error);
  }
}
if (proofError) throw proofError;
if (cleanupErrors.length) {
  throw new AggregateError(cleanupErrors, 'Fixture cleanup failed');
}
