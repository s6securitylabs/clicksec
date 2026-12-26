import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MongoClient, ObjectId } from 'mongodb';

import { createAIReadProof } from './clicksec-ai-read-proof.mjs';
import { createDetectionReadProof } from './clicksec-detection-read-proof.mjs';
import {
  assertPrivilegeDenied,
  clickHouseCode,
} from './clicksec-tenant-negative-probes.mjs';

// All indexed arrays below are fixed two-team fixture data. The file path is
// explicitly supplied for this disposable proof, never an API request value.
// eslint.config.mjs turns off the two security rules this would trip.

const { fetch } = globalThis;

const chUrl = process.env.CLICKSEC_TENANT_BOUNDARY_URL;
const apiUrl = process.env.CLICKSEC_TENANT_PROOF_API_URL;
const mongoUri = process.env.CLICKSEC_TENANT_PROOF_MONGO_URI;
const bindingFile = process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE;
const adminPassword = process.env.CLICKSEC_TENANT_PROOF_CH_ADMIN_PASSWORD;
if (process.env.CLICKSEC_TENANT_PROOF_ISOLATED !== '1') {
  throw new Error('Explicit disposable fixture required');
}
for (const endpoint of [chUrl, apiUrl, mongoUri]) {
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
const parent = lstatSync(bindingDirectory);
if (
  dirname(bindingDirectory) !== '/tmp' ||
  !basename(bindingDirectory).startsWith('clicksec-managed-read-proof-') ||
  basename(bindingFile) !== 'clicksec-managed-read-proof.json' ||
  !parent.isDirectory() ||
  parent.uid !== process.getuid() ||
  (parent.mode & 0o077) !== 0 ||
  existsSync(bindingFile)
) {
  throw new Error('Proof requires a fresh private disposable binding path');
}

const nonce = `${process.pid}_${Date.now()}`;
const databases = [
  `clicksec_p3_managed_a_${nonce}`,
  `clicksec_p3_managed_b_${nonce}`,
];
const users = [
  `clicksec_p3_managed_a_${nonce}`,
  `clicksec_p3_managed_b_${nonce}`,
];
const passwords = [
  randomBytes(16).toString('hex'),
  randomBytes(16).toString('hex'),
];
const tables = ['otel_logs', 'otel_traces', 'otel_metrics_gauge'];
const mongo = new MongoClient(mongoUri);
const createdUsers = [];
const createdDatabases = [];
const mcpClients = [];

async function request(
  url,
  { method = 'GET', cookie, json, body, headers = {} } = {},
) {
  const response = await fetch(new URL(url, apiUrl), {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: json ? JSON.stringify(json) : body,
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  });
  return {
    status: response.status,
    body: await response.text(),
    cookie: response.headers.getSetCookie()[0]?.split(';')[0],
  };
}

const sql = (
  query,
  username = 'default',
  password = adminPassword,
  experimental = false,
) =>
  request(
    experimental ? `${chUrl}/?allow_experimental_time_series_table=1` : chUrl,
    {
      method: 'POST',
      body: query,
      headers: { 'X-ClickHouse-User': username, 'X-ClickHouse-Key': password },
    },
  );

async function mustSql(query, experimental = false) {
  const result = await sql(query, 'default', adminPassword, experimental);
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

let proofError;
const cleanupErrors = [];
try {
  await mongo.connect();
  const metadata = mongo.db('hyperdx-test');
  for (let i = 0; i < 2; i++) {
    const database = databases[i];
    const user = users[i];
    await mustSql(`CREATE DATABASE ${database}`);
    createdDatabases.push(database);
    await mustSql(
      `CREATE USER ${user} IDENTIFIED WITH plaintext_password BY '${passwords[i]}'`,
    );
    createdUsers.push(user);
    for (const table of tables) {
      await mustSql(
        `CREATE TABLE ${database}.${table} (Marker String, TeamClaim String) ENGINE = MergeTree ORDER BY Marker`,
      );
      await mustSql(
        `INSERT INTO ${database}.${table} VALUES ('owner-${i}', '${i}'), ('forged-${i}', '${1 - i}'), ('unmarked-${i}', '')`,
      );
    }
    await mustSql(
      `CREATE TABLE ${database}.mcp_logs (Timestamp DateTime64(3), Body String) ENGINE = MergeTree ORDER BY Timestamp`,
    );
    await mustSql(
      `INSERT INTO ${database}.mcp_logs VALUES (now64(3), 'mcp-owner-${i}')`,
    );
    await mustSql(
      `CREATE TABLE ${database}.case_logs (Timestamp DateTime64(3), Body String, __clicksec_event_id String) ENGINE = MergeTree ORDER BY (__clicksec_event_id, Timestamp)`,
    );
    await mustSql(
      `INSERT INTO ${database}.case_logs VALUES (now64(3), 'case-owner-${i}', 'case-event-${i}')`,
    );
    await mustSql(
      `CREATE TABLE ${database}.mcp_traces (Timestamp DateTime64(3), TraceId String, SpanId String, ParentSpanId String, SpanName String, SpanKind String, ServiceName String, Duration UInt64, StatusCode String, StatusMessage String, SpanAttributes Map(String, String)) ENGINE = MergeTree ORDER BY (TraceId, Timestamp)`,
    );
    await mustSql(
      `INSERT INTO ${database}.mcp_traces VALUES (now64(3), 'managed-trace-${i}', 'managed-span-${i}', '', 'managed-operation-${i}', 'SPAN_KIND_SERVER', 'managed-service-${i}', 1000000, 'STATUS_CODE_OK', '', map('team', '${i}'))`,
    );
    await mustSql(
      `CREATE TABLE ${database}.mcp_trace_logs (Timestamp DateTime64(3), TraceId String, SpanId String, Body String, ServiceName String, SeverityText String) ENGINE = MergeTree ORDER BY (TraceId, Timestamp)`,
    );
    await mustSql(
      `INSERT INTO ${database}.mcp_trace_logs VALUES (now64(3), 'managed-trace-0', 'managed-span-0', 'trace-log-owner-${i}', 'managed-service-${i}', 'INFO')`,
    );
    await mustSql(`CREATE TABLE ${database}.prom_ts ENGINE = TimeSeries`, true);
    await mustSql(
      `INSERT INTO ${database}.prom_ts (metric_name, tags, time_series) VALUES ('owner_metric_${i}', map('team', '${i}'), [(toDateTime64('2023-11-14 22:13:20', 3), ${i + 1}.)])`,
      true,
    );
    await mustSql(`GRANT SELECT ON ${database}.* TO ${user}`);
    // Native PromQL functions materialize intermediate results. This is a
    // physical feasibility grant only; production grant scope needs review.
    await mustSql(`GRANT CREATE TEMPORARY TABLE ON *.* TO ${user}`);
  }

  const emailA = `managedproof${nonce.replaceAll('_', '')}@example.com`;
  const password = 'ClicksecTest2#Only';
  const registration = await request('/register/password', {
    method: 'POST',
    json: { email: emailA, password, confirmPassword: password },
  });
  assert.equal(registration.status, 200, registration.body);
  const original = await metadata
    .collection('users')
    .findOne({ email: emailA });
  assert.ok(original?.team instanceof ObjectId);
  assert.ok(original.accessKey);
  const teamA = original.team.toString();
  const teamBId = new ObjectId();
  const teamB = teamBId.toString();
  const accessKeyB = randomUUID();
  // Copy the test account's password hash into a second disposable team.
  await metadata.collection('teams').insertOne({
    _id: teamBId,
    name: 'Managed proof B',
    apiKey: randomUUID(),
    hookId: randomUUID(),
    collectorAuthenticationEnforced: true,
  });
  await metadata.collection('users').insertOne({
    ...original,
    _id: new ObjectId(),
    email: `b-${emailA}`,
    name: 'Managed proof B',
    team: teamBId,
    accessKey: accessKeyB,
  });
  const accessKeys = [original.accessKey, accessKeyB];
  const cookies = [];
  for (const email of [emailA, `b-${emailA}`]) {
    const login = await request('/login/password', {
      method: 'POST',
      json: { email, password },
    });
    assert.equal(login.status, 303, login.body);
    assert.ok(login.cookie);
    cookies.push(login.cookie);
  }

  const createConnection = async (cookie, name, username, secret) => {
    const response = await request('/connections', {
      method: 'POST',
      cookie,
      json: { name, host: chUrl, username, password: secret },
    });
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).id;
  };
  const bound = [
    await createConnection(cookies[0], 'Bound A', 'api', 'api'),
    await createConnection(cookies[1], 'Bound B', '', ''),
  ];
  const edited = await request(`/connections/${bound[0]}`, {
    method: 'PUT',
    cookie: cookies[0],
    json: {
      id: bound[0],
      name: 'Client edited bound A',
      host: 'http://127.0.0.1:1',
      username: 'default',
      password: 'client-edited',
      isPrometheusEndpoint: true,
    },
  });
  assert.equal(edited.status, 200, edited.body);
  const broad = await createConnection(cookies[0], 'Broad A', 'api', 'api');
  const implicit = await createConnection(cookies[0], 'Default A', '', '');
  const sourceIds = [new ObjectId(), new ObjectId()];
  await metadata.collection('sources').insertMany(
    [0, 1].map(i => ({
      _id: sourceIds[i],
      team: i === 0 ? original.team : teamBId,
      kind: 'log',
      name: `Managed MCP source ${i}`,
      connection: new ObjectId(bound[i]),
      from: { databaseName: databases[i], tableName: 'mcp_logs' },
      timestampValueExpression: 'Timestamp',
      bodyExpression: 'Body',
      defaultTableSelectExpression: 'Timestamp, Body',
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
  );
  const quarantinedSourceId = new ObjectId();
  await metadata.collection('sources').insertOne({
    _id: quarantinedSourceId,
    team: original.team,
    kind: 'log',
    name: 'Unverified historical source',
    connection: new ObjectId(bound[0]),
    from: { databaseName: databases[1], tableName: 'mcp_logs' },
    timestampValueExpression: 'Timestamp',
    bodyExpression: 'Body',
    defaultTableSelectExpression: 'Timestamp, Body',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const ownTraceLogSourceId = new ObjectId();
  const foreignDatabaseLogSourceId = new ObjectId();
  const wrongConnectionLogSourceId = new ObjectId();
  const ownTraceSourceId = new ObjectId();
  const foreignDatabaseTraceSourceId = new ObjectId();
  const wrongConnectionTraceSourceId = new ObjectId();
  const sourceTimestamps = { createdAt: new Date(), updatedAt: new Date() };
  const traceLogSource = (id, connection, database, name) => ({
    _id: id,
    team: original.team,
    kind: 'log',
    name,
    connection: new ObjectId(connection),
    from: { databaseName: database, tableName: 'mcp_trace_logs' },
    timestampValueExpression: 'Timestamp',
    bodyExpression: 'Body',
    severityTextExpression: 'SeverityText',
    serviceNameExpression: 'ServiceName',
    traceIdExpression: 'TraceId',
    spanIdExpression: 'SpanId',
    ...sourceTimestamps,
  });
  const traceSource = (id, logSourceId, name) => ({
    _id: id,
    team: original.team,
    kind: 'trace',
    name,
    connection: new ObjectId(bound[0]),
    from: { databaseName: databases[0], tableName: 'mcp_traces' },
    timestampValueExpression: 'Timestamp',
    traceIdExpression: 'TraceId',
    spanIdExpression: 'SpanId',
    parentSpanIdExpression: 'ParentSpanId',
    spanNameExpression: 'SpanName',
    spanKindExpression: 'SpanKind',
    durationExpression: 'Duration',
    durationPrecision: 9,
    serviceNameExpression: 'ServiceName',
    statusCodeExpression: 'StatusCode',
    statusMessageExpression: 'StatusMessage',
    eventAttributesExpression: 'SpanAttributes',
    logSourceId: logSourceId.toString(),
    ...sourceTimestamps,
  });
  await metadata
    .collection('sources')
    .insertMany([
      traceLogSource(
        ownTraceLogSourceId,
        bound[0],
        databases[0],
        'Verified linked logs',
      ),
      traceLogSource(
        foreignDatabaseLogSourceId,
        bound[0],
        databases[1],
        'Unverified linked logs in foreign database',
      ),
      traceLogSource(
        wrongConnectionLogSourceId,
        bound[1],
        databases[1],
        'Unverified linked logs on foreign Connection',
      ),
      traceSource(
        ownTraceSourceId,
        ownTraceLogSourceId,
        'Managed trace with verified logs',
      ),
      traceSource(
        foreignDatabaseTraceSourceId,
        foreignDatabaseLogSourceId,
        'Managed trace with quarantined foreign-database logs',
      ),
      traceSource(
        wrongConnectionTraceSourceId,
        wrongConnectionLogSourceId,
        'Managed trace with quarantined foreign-Connection logs',
      ),
    ]);

  const caseSourceIds = [new ObjectId(), new ObjectId()];
  const quarantinedCaseSourceId = new ObjectId();
  await metadata.collection('sources').insertMany([
    ...[0, 1].map(i => ({
      _id: caseSourceIds[i],
      team: i === 0 ? original.team : teamBId,
      kind: 'log',
      name: `Managed case evidence ${i}`,
      connection: new ObjectId(bound[i]),
      from: { databaseName: databases[i], tableName: 'case_logs' },
      timestampValueExpression: 'Timestamp',
      bodyExpression: 'Body',
      ...sourceTimestamps,
    })),
    {
      _id: quarantinedCaseSourceId,
      team: original.team,
      kind: 'log',
      name: 'Unverified historical case evidence',
      connection: new ObjectId(bound[0]),
      from: { databaseName: databases[1], tableName: 'case_logs' },
      timestampValueExpression: 'Timestamp',
      bodyExpression: 'Body',
      ...sourceTimestamps,
    },
  ]);
  const caseIds = [new ObjectId(), new ObjectId()];
  const caseTimestamp = new Date();
  await metadata.collection('cases').insertMany(
    [0, 1].map(i => ({
      _id: caseIds[i],
      team: i === 0 ? original.team : teamBId,
      name: `Managed evidence proof ${i}`,
      status: 'open',
      summary: null,
      evidence: [
        {
          sourceId: caseSourceIds[i],
          eventId: `case-event-${i}`,
          observedAt: caseTimestamp,
          note: null,
          addedAt: caseTimestamp,
        },
        {
          sourceId: caseSourceIds[1 - i],
          eventId: `case-event-${1 - i}`,
          observedAt: caseTimestamp,
          note: null,
          addedAt: caseTimestamp,
        },
        ...(i === 0
          ? [
              {
                sourceId: quarantinedCaseSourceId,
                eventId: 'case-event-1',
                observedAt: caseTimestamp,
                note: null,
                addedAt: caseTimestamp,
              },
            ]
          : []),
      ],
      createdAt: caseTimestamp,
      updatedAt: caseTimestamp,
    })),
  );

  const createMcpClient = async index => {
    const transport = new StreamableHTTPClientTransport(
      new URL('/mcp', apiUrl),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${accessKeys[index]}` },
        },
      },
    );
    const client = new Client({
      name: `clicksec-managed-proof-${index}`,
      version: '1.0.0',
    });
    await client.connect(transport);
    mcpClients.push(client);
    return client;
  };
  const mcp = async (client, name, args) =>
    client.callTool({ name, arguments: args });
  const mcpText = result =>
    result.content?.find(item => item.type === 'text')?.text ?? '';
  const externalApi = (index, path, json) =>
    request(path, {
      method: 'POST',
      json,
      headers: { Authorization: `Bearer ${accessKeys[index]}` },
    });
  const externalSearch = (index, sourceId, overrides = {}) =>
    externalApi(index, '/api/v2/search', {
      sourceId: sourceId.toString(),
      startTime: new Date(Date.now() - 60_000).toISOString(),
      endTime: new Date(Date.now() + 60_000).toISOString(),
      select: 'Timestamp, Body',
      ...overrides,
    });
  const externalChartSeries = (sourceId, series = {}) => ({
    sourceId: sourceId.toString(),
    aggFn: 'count',
    where: '',
    groupBy: [],
    ...series,
  });
  const externalCharts = (index, series) =>
    externalApi(index, '/api/v2/charts/series', {
      startTime: Date.now() - 60_000,
      endTime: Date.now() + 60_000,
      seriesReturnType: 'column',
      series,
    });
  const externalChart = (index, sourceId, series = {}) =>
    externalCharts(index, [externalChartSeries(sourceId, series)]);
  const caseTimeline = index =>
    request(`/cases/${caseIds[index].toString()}/timeline`, {
      cookie: cookies[index],
    });
  const detectionRead = await createDetectionReadProof({
    request,
    cookies,
    metadata,
    teams: [teamA, teamB],
    sourceIds,
    unverifiedSourceIds: [quarantinedSourceId, wrongConnectionLogSourceId],
  });
  const aiRead = createAIReadProof({ request, cookies, sourceIds });
  const mcpReaders = [await createMcpClient(0), await createMcpClient(1)];
  const proxy = (
    index,
    connectionId,
    query,
    path = '/clickhouse-proxy/',
    headers = {},
  ) =>
    request(path, {
      method: 'POST',
      cookie: cookies[index],
      body: query,
      headers: {
        'Content-Type': 'text/plain',
        'x-hyperdx-connection-id': connectionId,
        ...headers,
      },
    });

  await aiRead?.blocked(null, sourceIds[0], 401);
  await aiRead?.blocked(
    0,
    sourceIds[0],
    503,
    'Managed ClickSec AI metadata read unavailable',
  );
  await detectionRead.blocked(
    0,
    'Managed ClickSec detection preview unavailable',
  );
  const unavailable = await proxy(0, bound[0], 'SELECT 1');
  assert.equal(unavailable.status, 503, unavailable.body);
  const unavailableMcp = await mcp(mcpReaders[0], 'clickstack_sql', {
    connectionId: bound[0],
    sql: 'SELECT 1',
  });
  assert.equal(unavailableMcp.isError, true, mcpText(unavailableMcp));
  assert.match(mcpText(unavailableMcp), /Managed ClickSec read unavailable/);
  assert.equal((await externalSearch(0, sourceIds[0])).status, 503);
  assert.equal((await externalChart(0, sourceIds[0])).status, 503);
  const unavailableCase = await caseTimeline(0);
  assert.equal(unavailableCase.status, 200, unavailableCase.body);
  assert.deepEqual(
    (({ total, resolved, unavailable, partial }) => ({
      total,
      resolved,
      unavailable,
      partial,
    }))(JSON.parse(unavailableCase.body).data),
    { total: 3, resolved: 0, unavailable: 3, partial: true },
  );
  assert.ok(!unavailableCase.body.includes('case-owner-1'));
  const bindings = [0, 1].map(i => ({
    teamId: i === 0 ? teamA : teamB,
    connectionId: bound[i],
    database: databases[i],
    host: chUrl,
    username: users[i],
    password: passwords[i],
  }));
  writeBindings(bindings);

  await detectionRead.negatives(databases);
  await mustSql('SYSTEM FLUSH LOGS');
  const deniedPreview = await mustSql(
    `SELECT exception_code FROM system.query_log WHERE user = '${users[0]}' AND exception_code = 497 AND position(query, '__hdx_value') > 0 AND position(query, '${databases[1]}.mcp_logs') > 0 FORMAT JSONEachRow`,
  );
  assert.ok(
    deniedPreview.trim(),
    'Live detection SQL privilege denial absent from physical query log',
  );
  assert.equal(
    JSON.parse(deniedPreview.trim().split('\n')[0]).exception_code,
    497,
  );
  console.log(
    'managed detection preview: own-only grouped counts for two teams; cross-team searches/Source refs and unverified Sources unavailable; own qualified SQL passes and foreign query_log code497; recovery without fabricated zero windows',
  );

  if (aiRead) {
    for (let i = 0; i < 2; i++) {
      await aiRead.own(i);
      await aiRead.blocked(i, sourceIds[1 - i], 404, 'Invalid source');
    }
    for (const sourceId of [quarantinedSourceId, wrongConnectionLogSourceId]) {
      await aiRead.blocked(0, sourceId, 403, 'AI metadata Source is outside');
    }
    // Same authenticated Source, same subquery shape: own SQL works; foreign
    // SQL must reach and be denied by storage, before model request creation.
    const setTimestamp = database =>
      metadata.collection('sources').updateOne(
        { _id: sourceIds[0] },
        {
          $set: {
            timestampValueExpression: `(SELECT max(Timestamp) FROM ${database}.mcp_logs)`,
          },
        },
      );
    await setTimestamp(databases[0]);
    await aiRead.own(0);
    await setTimestamp(databases[1]);
    await aiRead.blocked(0, sourceIds[0], 500);
    await mustSql('SYSTEM FLUSH LOGS');
    const deniedMetadata = await mustSql(
      `SELECT exception_code FROM system.query_log WHERE user = '${users[0]}' AND exception_code = 497 AND position(query, 'WITH sampledData') > 0 AND position(query, '${databases[1]}.mcp_logs') > 0 FORMAT JSONEachRow`,
    );
    assert.ok(
      deniedMetadata.trim(),
      'AI metadata SQL privilege denial absent from physical query log',
    );
    assert.equal(
      JSON.parse(deniedMetadata.trim().split('\n')[0]).exception_code,
      497,
    );
    console.log(
      'managed AI metadata: physical query_log records code497 for the authenticated foreign timestamp subquery',
    );
    await metadata
      .collection('sources')
      .updateOne(
        { _id: sourceIds[0] },
        { $set: { timestampValueExpression: 'Timestamp' } },
      );
    await aiRead.own(0);
    console.log(
      'managed AI metadata: own-only prompts for two teams; unauthenticated/cross-team/unverified Sources blocked before sentinel; matched raw timestamp subquery denied by storage and recovered',
    );
  }

  for (let i = 0; i < 2; i++) {
    const timeline = await caseTimeline(i);
    assert.equal(timeline.status, 200, timeline.body);
    const timelineData = JSON.parse(timeline.body).data;
    assert.equal(timelineData.total, i === 0 ? 3 : 2, timeline.body);
    assert.equal(timelineData.resolved, 1, timeline.body);
    assert.equal(timelineData.unavailable, i === 0 ? 2 : 1, timeline.body);
    assert.equal(timelineData.partial, true, timeline.body);
    assert.ok(timeline.body.includes(`case-owner-${i}`), timeline.body);
    assert.ok(!timeline.body.includes(`case-owner-${1 - i}`), timeline.body);
  }
  console.log(
    'managed case evidence: two authenticated teams resolve only own synthetic rows; cross-team references and the unverified historical Source remain unavailable; missing binding fails closed',
  );

  for (let i = 0; i < 2; i++) {
    const ownSql = await mcp(mcpReaders[i], 'clickstack_sql', {
      connectionId: bound[i],
      sql: 'SELECT Marker FROM otel_logs ORDER BY Marker',
    });
    assert.notEqual(ownSql.isError, true, mcpText(ownSql));
    assert.ok(mcpText(ownSql).includes(`owner-${i}`), mcpText(ownSql));
    assert.ok(mcpText(ownSql).includes(`forged-${i}`), mcpText(ownSql));
    assert.ok(mcpText(ownSql).includes(`unmarked-${i}`), mcpText(ownSql));
    assert.ok(!mcpText(ownSql).includes(`owner-${1 - i}`), mcpText(ownSql));

    const foreignSql = await mcp(mcpReaders[i], 'clickstack_sql', {
      connectionId: bound[i],
      sql: `SELECT Marker FROM ${databases[1 - i]}.otel_logs`,
    });
    assert.equal(foreignSql.isError, true, mcpText(foreignSql));
    assert.ok(
      !mcpText(foreignSql).includes(`owner-${1 - i}`),
      mcpText(foreignSql),
    );

    const sourceRead = await mcp(mcpReaders[i], 'clickstack_search', {
      sourceId: sourceIds[i].toString(),
      startTime: new Date(Date.now() - 60_000).toISOString(),
      endTime: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.notEqual(sourceRead.isError, true, mcpText(sourceRead));
    assert.ok(
      mcpText(sourceRead).includes(`mcp-owner-${i}`),
      mcpText(sourceRead),
    );
    assert.ok(
      !mcpText(sourceRead).includes(`mcp-owner-${1 - i}`),
      mcpText(sourceRead),
    );
  }
  for (const id of [broad, implicit, bound[1]]) {
    const rejected = await mcp(mcpReaders[0], 'clickstack_sql', {
      connectionId: id,
      sql: `SELECT Marker FROM ${databases[1]}.otel_logs`,
    });
    assert.equal(rejected.isError, true, mcpText(rejected));
    assert.doesNotMatch(mcpText(rejected), /owner-1/);
  }
  const quarantined = await mcp(mcpReaders[0], 'clickstack_search', {
    sourceId: quarantinedSourceId.toString(),
  });
  assert.equal(quarantined.isError, true, mcpText(quarantined));
  assert.match(mcpText(quarantined), /Source is not bound/);
  const ownTrace = await mcp(mcpReaders[0], 'clickstack_trace_waterfall', {
    sourceId: ownTraceSourceId.toString(),
    traceId: 'managed-trace-0',
  });
  assert.notEqual(ownTrace.isError, true, mcpText(ownTrace));
  const ownTraceOutput = JSON.parse(mcpText(ownTrace));
  assert.equal(ownTraceOutput.spans[0].spanId, 'managed-span-0');
  assert.equal(ownTraceOutput.logs[0].body, 'trace-log-owner-0');
  assert.ok(!mcpText(ownTrace).includes('trace-log-owner-1'));
  for (const [sourceId, expected] of [
    [foreignDatabaseTraceSourceId, /Source is not bound/],
    [wrongConnectionTraceSourceId, /not the managed ClickSec read/],
  ]) {
    const trace = await mcp(mcpReaders[0], 'clickstack_trace_waterfall', {
      sourceId: sourceId.toString(),
      traceId: 'managed-trace-0',
    });
    assert.notEqual(trace.isError, true, mcpText(trace));
    const output = JSON.parse(mcpText(trace));
    assert.equal(output.spans[0].spanId, 'managed-span-0');
    assert.equal(output.logs, undefined);
    assert.match(output.logsNote, expected);
    assert.ok(!mcpText(trace).includes('trace-log-owner-1'));
  }
  console.log(
    'managed MCP: authenticated teams read own raw SQL and Source rows; verified trace logs returned; foreign SQL, broad/default/wrong-team IDs denied; unverified Sources and linked foreign-database/Connection logs quarantined; edited Connection ignored',
  );

  for (let i = 0; i < 2; i++) {
    const search = await externalSearch(i, sourceIds[i]);
    assert.equal(search.status, 200, search.body);
    assert.ok(search.body.includes(`mcp-owner-${i}`), search.body);
    assert.ok(!search.body.includes(`mcp-owner-${1 - i}`), search.body);

    const chart = await externalChart(i, sourceIds[i]);
    assert.equal(chart.status, 200, chart.body);
    const chartRows = JSON.parse(chart.body).data;
    assert.ok(Array.isArray(chartRows) && chartRows.length > 0, chart.body);
    assert.equal(chartRows[0].series_0, '1', chart.body);

    const crossTeamSource = await externalSearch(i, sourceIds[1 - i]);
    assert.equal(crossTeamSource.status, 404, crossTeamSource.body);
    assert.ok(
      !crossTeamSource.body.includes(`mcp-owner-${1 - i}`),
      crossTeamSource.body,
    );
    const crossTeamChart = await externalChart(i, sourceIds[1 - i]);
    assert.equal(crossTeamChart.status, 404, crossTeamChart.body);
    assert.ok(
      !crossTeamChart.body.includes(`mcp-owner-${1 - i}`),
      crossTeamChart.body,
    );
  }
  for (const sourceId of [quarantinedSourceId, wrongConnectionLogSourceId]) {
    const search = await externalSearch(0, sourceId);
    assert.equal(search.status, 403, search.body);
    assert.ok(!search.body.includes('mcp-owner-1'), search.body);
    const chart = await externalChart(0, sourceId);
    assert.equal(chart.status, 403, chart.body);
    assert.ok(!chart.body.includes('mcp-owner-1'), chart.body);
  }
  const mixedChart = await externalCharts(0, [
    externalChartSeries(sourceIds[0]),
    externalChartSeries(quarantinedSourceId),
  ]);
  assert.equal(mixedChart.status, 403, mixedChart.body);
  assert.ok(!mixedChart.body.includes('mcp-owner-1'), mixedChart.body);
  const foreignSelect = await externalSearch(0, sourceIds[0], {
    select: `Timestamp, (SELECT any(Body) FROM ${databases[1]}.mcp_logs) AS ForeignBody`,
  });
  assert.ok([400, 500].includes(foreignSelect.status), foreignSelect.body);
  assert.ok(!foreignSelect.body.includes('mcp-owner-1'), foreignSelect.body);
  const ownChartSubquery = await externalChart(0, sourceIds[0], {
    whereLanguage: 'sql',
    where: `1 = 1 AND (SELECT count() FROM ${databases[0]}.mcp_logs) > 0`,
  });
  assert.equal(ownChartSubquery.status, 200, ownChartSubquery.body);
  const foreignChart = await externalChart(0, sourceIds[0], {
    whereLanguage: 'sql',
    where: `1 = 1 AND (SELECT count() FROM ${databases[1]}.mcp_logs) > 0`,
  });
  assert.equal(foreignChart.status, 500, foreignChart.body);
  assert.match(foreignChart.body, /Not enough privileges/);
  assert.ok(foreignChart.body.includes(databases[1]), foreignChart.body);
  assert.ok(!foreignChart.body.includes('mcp-owner-1'), foreignChart.body);
  console.log(
    'managed external API: two authenticated teams search/chart own Source rows through server readers; cross-team Source IDs 404; foreign-database, unbound and mixed Sources 403; own qualified chart subquery passed and foreign subquery returned a ClickHouse privilege denial; edited Connection ignored',
  );

  const prometheus = (index, connectionId, path, params = {}) => {
    const url = new URL(`/v1/prometheus${path}`, apiUrl);
    for (const [key, value] of Object.entries({
      connectionId,
      ...params,
    }))
      url.searchParams.set(key, value);
    return request(url.toString(), { cookie: cookies[index] });
  };
  const prometheusCases = [
    [
      '/query',
      { query: 'owner_metric_0', time: '1700000000', table: 'prom_ts' },
    ],
    [
      '/query_range',
      {
        query: 'owner_metric_0',
        start: '1700000000',
        end: '1700000060',
        step: '60',
        table: 'prom_ts',
      },
    ],
    ['/label/__name__/values', { table: 'prom_ts' }],
    [
      '/query_exemplars',
      {
        query: 'owner_metric_0',
        start: '1700000000',
        end: '1700000060',
        table: 'prom_ts',
      },
    ],
  ];
  for (const [path, params] of prometheusCases) {
    const rejected = await prometheus(0, broad, path, params);
    assert.equal(rejected.status, 403, rejected.body);
  }
  // The bound Connection's edited host and broad password must not select the
  // Prometheus upstream or a ClickHouse credential. The client also attempts
  // to select the other database through the Prometheus query parameter.
  for (let i = 0; i < 2; i++) {
    for (const [path, params] of prometheusCases) {
      const own = await prometheus(i, bound[i], path, {
        ...params,
        query:
          path === '/label/__name__/values' ? undefined : `owner_metric_${i}`,
        database: databases[1 - i],
      });
      assert.equal(own.status, 200, `${path}: ${own.body}`);
      if (path !== '/query_exemplars') {
        assert.ok(own.body.includes(`owner_metric_${i}`), own.body);
        assert.ok(!own.body.includes(`owner_metric_${1 - i}`), own.body);
      }
    }
    const foreignMetric = await prometheus(i, bound[i], '/query', {
      query: `owner_metric_${1 - i}`,
      time: '1700000000',
      table: 'prom_ts',
      database: databases[1 - i],
    });
    assert.equal(foreignMetric.status, 200, foreignMetric.body);
    assert.ok(!foreignMetric.body.includes(`owner_metric_${1 - i}`));
    const foreignTable = await prometheus(i, bound[i], '/query', {
      query: `owner_metric_${1 - i}`,
      time: '1700000000',
      table: `${databases[1 - i]}.prom_ts`,
    });
    assert.equal(foreignTable.status, 400, foreignTable.body);
    assert.ok(!foreignTable.body.includes(`owner_metric_${1 - i}`));
  }
  console.log(
    'managed Prometheus: bound queries/ranges/labels own metric, foreign metric empty, qualified foreign table refused; client database and edited Connection ignored; unbound IDs 403',
  );

  for (let i = 0; i < 2; i++) {
    for (const table of tables) {
      const own = await proxy(
        i,
        bound[i],
        `SELECT Marker FROM ${table} ORDER BY Marker`,
      );
      assert.equal(own.status, 200, own.body);
      assert.deepEqual(own.body.trim().split('\n'), [
        `forged-${i}`,
        `owner-${i}`,
        `unmarked-${i}`,
      ]);
      assertPrivilegeDenied(
        await proxy(
          i,
          bound[i],
          `SELECT Marker FROM ${databases[1 - i]}.${table}`,
        ),
        `owner-${1 - i}`,
      );
    }
    for (const query of [
      `SELECT Marker FROM ${databases[0]}.otel_logs UNION ALL SELECT Marker FROM ${databases[1 - i]}.otel_logs`,
      `SELECT a.Marker FROM ${databases[i]}.otel_logs a JOIN ${databases[1 - i]}.otel_logs b ON a.Marker=b.Marker`,
      `SELECT Marker FROM ${databases[i]}.otel_logs WHERE Marker IN (SELECT Marker FROM ${databases[1 - i]}.otel_logs)`,
      `INSERT INTO ${databases[i]}.otel_logs VALUES ('bad', 'bad')`,
      "SELECT * FROM url('http://127.0.0.1:1/', 'LineAsString') LIMIT 1",
      "SELECT * FROM remote('127.0.0.1:9000', 'default', 'system', 'one') LIMIT 1",
    ]) {
      assertPrivilegeDenied(await proxy(i, bound[i], query), `owner-${1 - i}`);
    }
    const param = await proxy(
      i,
      bound[i],
      "SELECT Marker FROM otel_logs WHERE Marker = 'owner-" + i + "'",
      '/clickhouse-proxy/?database=' +
        databases[1 - i] +
        '&default_database=' +
        databases[1 - i],
    );
    assert.equal(param.status, 200, param.body);
    assert.equal(param.body.trim(), `owner-${i}`);
  }
  for (const id of [broad, implicit, bound[1]]) {
    const rejected = await proxy(
      0,
      id,
      `SELECT Marker FROM ${databases[1]}.otel_logs`,
    );
    assert.equal(rejected.status, 403, rejected.body);
    assert.ok(!rejected.body.includes('owner-1'));
  }
  // The binding itself is server-controlled, but a mistaken pointer to a
  // different team's Connection must still fail the team-filtered lookup.
  writeBindings([{ ...bindings[0], connectionId: bound[1] }]);
  assert.equal((await proxy(0, bound[1], 'SELECT 1')).status, 404);
  const wrongOwnerMcp = await mcp(mcpReaders[0], 'clickstack_sql', {
    connectionId: bound[1],
    sql: 'SELECT 1',
  });
  assert.equal(wrongOwnerMcp.isError, true, mcpText(wrongOwnerMcp));
  assert.match(mcpText(wrongOwnerMcp), /Connection not found/);
  writeBindings(bindings);
  const spoofed = await proxy(
    0,
    bound[0],
    `SELECT Marker FROM ${databases[1]}.otel_logs`,
    '/clickhouse-proxy/?user=default&password=api&database=' + databases[1],
    {
      'X-ClickHouse-User': 'default',
      'X-ClickHouse-Key': '',
      'X-ClickHouse-Database': databases[1],
    },
  );
  assertPrivilegeDenied(spoofed, 'owner-1');
  console.log(
    'managed proxy: two authenticated teams own 6/6 table reads; foreign 6/6 and 12 raw SQL probes code 497; broad/default/wrong-team IDs 403; wrong-owner bound ID 404',
  );

  const rotated = randomBytes(16).toString('hex');
  await mustSql(
    `ALTER USER ${users[0]} IDENTIFIED WITH plaintext_password BY '${rotated}'`,
  );
  const stale = await proxy(0, bound[0], 'SELECT Marker FROM otel_logs');
  assert.equal(clickHouseCode(stale), 516, stale.body);
  const stalePrometheus = await prometheus(0, bound[0], '/query', {
    query: 'owner_metric_0',
    time: '1700000000',
    table: 'prom_ts',
  });
  assert.equal(stalePrometheus.status, 400, stalePrometheus.body);
  assert.ok(
    stalePrometheus.body.includes('Authentication failed'),
    stalePrometheus.body,
  );
  const staleMcp = await mcp(mcpReaders[0], 'clickstack_sql', {
    connectionId: bound[0],
    sql: 'SELECT Marker FROM otel_logs',
  });
  assert.equal(staleMcp.isError, true, mcpText(staleMcp));
  const staleExternalSearch = await externalSearch(0, sourceIds[0]);
  assert.equal(staleExternalSearch.status, 500, staleExternalSearch.body);
  const staleExternalChart = await externalChart(0, sourceIds[0]);
  assert.equal(staleExternalChart.status, 500, staleExternalChart.body);
  const staleCase = await caseTimeline(0);
  assert.equal(staleCase.status, 200, staleCase.body);
  assert.equal(JSON.parse(staleCase.body).data.resolved, 0, staleCase.body);
  assert.ok(!staleCase.body.includes('case-owner-1'), staleCase.body);
  await aiRead?.blocked(0, sourceIds[0], 500);
  await detectionRead.blocked(
    0,
    'Preview query failed; no result can be reported',
  );
  bindings[0].password = rotated;
  writeBindings(bindings);
  const recovered = await proxy(
    0,
    bound[0],
    "SELECT Marker FROM otel_logs WHERE Marker = 'owner-0'",
  );
  assert.equal(recovered.status, 200, recovered.body);
  assert.equal(recovered.body.trim(), 'owner-0');
  const recoveredPrometheus = await prometheus(0, bound[0], '/query', {
    query: 'owner_metric_0',
    time: '1700000000',
    table: 'prom_ts',
  });
  assert.equal(recoveredPrometheus.status, 200, recoveredPrometheus.body);
  assert.ok(recoveredPrometheus.body.includes('owner_metric_0'));
  const recoveredMcp = await mcp(mcpReaders[0], 'clickstack_sql', {
    connectionId: bound[0],
    sql: "SELECT Marker FROM otel_logs WHERE Marker = 'owner-0'",
  });
  assert.notEqual(recoveredMcp.isError, true, mcpText(recoveredMcp));
  assert.match(mcpText(recoveredMcp), /owner-0/);
  assert.equal((await externalSearch(0, sourceIds[0])).status, 200);
  assert.equal((await externalChart(0, sourceIds[0])).status, 200);
  await aiRead?.own(0);
  await detectionRead.own(0);
  const recoveredCase = await caseTimeline(0);
  assert.equal(recoveredCase.status, 200, recoveredCase.body);
  assert.equal(
    JSON.parse(recoveredCase.body).data.resolved,
    1,
    recoveredCase.body,
  );
  assert.ok(recoveredCase.body.includes('case-owner-0'), recoveredCase.body);
  assert.ok(!recoveredCase.body.includes('case-owner-1'), recoveredCase.body);
  writeBindings([bindings[1]]);
  assert.equal((await proxy(0, bound[0], 'SELECT 1')).status, 503);
  assert.equal(
    (
      await prometheus(0, bound[0], '/query_exemplars', {
        query: 'up',
        start: '1700000000',
        end: '1700000060',
      })
    ).status,
    503,
  );
  const absentMcp = await mcp(mcpReaders[0], 'clickstack_sql', {
    connectionId: bound[0],
    sql: 'SELECT 1',
  });
  assert.equal(absentMcp.isError, true, mcpText(absentMcp));
  assert.match(mcpText(absentMcp), /Managed ClickSec read unavailable/);
  assert.equal((await externalSearch(0, sourceIds[0])).status, 503);
  assert.equal((await externalChart(0, sourceIds[0])).status, 503);
  await aiRead?.blocked(
    0,
    sourceIds[0],
    503,
    'Managed ClickSec AI metadata read unavailable',
  );
  await detectionRead.blocked(
    0,
    'Managed ClickSec detection preview unavailable',
  );
  const absentCase = await caseTimeline(0);
  assert.equal(absentCase.status, 200, absentCase.body);
  assert.equal(JSON.parse(absentCase.body).data.resolved, 0, absentCase.body);
  assert.ok(!absentCase.body.includes('case-owner-1'), absentCase.body);
  writeBindings(bindings);
  assert.equal((await proxy(0, bound[0], 'SELECT 1')).status, 200);
  assert.equal(
    (
      await prometheus(0, bound[0], '/query_exemplars', {
        query: 'up',
        start: '1700000000',
        end: '1700000060',
      })
    ).status,
    200,
  );
  const restoredMcp = await mcp(mcpReaders[0], 'clickstack_sql', {
    connectionId: bound[0],
    sql: 'SELECT 1',
  });
  assert.notEqual(restoredMcp.isError, true, mcpText(restoredMcp));
  assert.equal((await externalSearch(0, sourceIds[0])).status, 200);
  assert.equal((await externalChart(0, sourceIds[0])).status, 200);
  await aiRead?.own(0);
  await detectionRead.own(0);
  const restoredCase = await caseTimeline(0);
  assert.equal(restoredCase.status, 200, restoredCase.body);
  assert.equal(
    JSON.parse(restoredCase.body).data.resolved,
    1,
    restoredCase.body,
  );
  assert.ok(restoredCase.body.includes('case-owner-0'), restoredCase.body);
  assert.ok(!restoredCase.body.includes('case-owner-1'), restoredCase.body);
  const deletion = await request(`/connections/${bound[0]}`, {
    method: 'DELETE',
    cookie: cookies[0],
  });
  assert.equal(deletion.status, 200, deletion.body);
  assert.equal((await proxy(0, bound[0], 'SELECT 1')).status, 404);
  assert.equal(
    (
      await prometheus(0, bound[0], '/query_exemplars', {
        query: 'up',
        start: '1700000000',
        end: '1700000060',
      })
    ).status,
    404,
  );
  const deletedMcp = await mcp(mcpReaders[0], 'clickstack_sql', {
    connectionId: bound[0],
    sql: 'SELECT 1',
  });
  assert.equal(deletedMcp.isError, true, mcpText(deletedMcp));
  assert.match(mcpText(deletedMcp), /Connection not found/);
  assert.equal((await externalSearch(0, sourceIds[0])).status, 404);
  assert.equal((await externalChart(0, sourceIds[0])).status, 404);
  await aiRead?.blocked(0, sourceIds[0], 500, 'Invalid connection');
  if (aiRead)
    console.log(
      'managed AI metadata: stale credential blocked before sentinel; private rotation recovered; mapping removal/restore blocked/recovered; deleted Connection blocked',
    );
  await detectionRead.blocked(0, 'Unknown connection');
  console.log(
    'managed detection preview: edited Connection ignored; stale reader refused; rotation and absent-mapping restore recovered; deleted Connection unavailable',
  );
  const deletedCase = await caseTimeline(0);
  assert.equal(deletedCase.status, 200, deletedCase.body);
  assert.equal(JSON.parse(deletedCase.body).data.resolved, 0, deletedCase.body);
  assert.ok(!deletedCase.body.includes('case-owner-1'), deletedCase.body);
  console.log(
    'managed proxy/MCP/external API/case evidence: edited bound Connection ignored; stale reader rejected; file rotation recovered; absent mapping failed closed/recovered; deleted bound Connection rejected or rendered unavailable',
  );
} catch (error) {
  proofError = error;
} finally {
  for (const client of mcpClients) {
    try {
      await client.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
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
if (cleanupErrors.length)
  throw new AggregateError(cleanupErrors, 'Fixture cleanup failed');
