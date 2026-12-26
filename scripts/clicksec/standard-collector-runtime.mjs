import assert from 'node:assert/strict';
import { request } from 'node:http';
import { join, resolve } from 'node:path';

export const OWNERSHIP_LABEL = 'io.clicksec.standard-durability';
export const DEFAULT_CAPACITY = 1024 * 1024 * 1024;
export const OVERFLOW_CAPACITY = 64 * 1024;
export const DEFAULT_OUTAGE_MS = 330_000;
// Existing authenticated product search schema/limiter: maxResults2000,
// 100 requests per API key per60s. Proof cadence leaves room below that limit.
export const PRODUCT_SEARCH_MAX_RESULTS = 2000;
export const SEARCH_POLL_INTERVAL_MS = 1000;
export const EVIDENCE_ROOT = '/tmp/clicksec-standard-durability-c878bdeb';

export function assertSafeManifest(manifest) {
  for (const entry of manifest.entries) {
    assert.ok(
      !entry.path.split('/').some(part => part.startsWith('.env')),
      'Denied .env must not be read by source verification',
    );
    assert.ok(
      !entry.path.includes('independent-acceptance'),
      'Denied evidence path',
    );
  }
}

// Genuine producer ambiguity: the full request is handed to the local transport,
// then the producer loses its channel without observing an acknowledgement.
// This intentionally makes no claim that the server did or did not admit it.
export function submitWithoutAcknowledgement(url, payload, token) {
  return new Promise(resolve => {
    const bytes = JSON.stringify(payload);
    const req = request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(bytes),
        authorization: token,
      },
    });
    let finished = false;
    req.on('error', error =>
      resolve({
        outcome: 'ambiguous',
        fullRequestWritten: finished,
        transportError: error.message,
      }),
    );
    req.on('response', response => response.resume());
    req.setTimeout(3000, () =>
      req.destroy(new Error('Producer transport timeout')),
    );
    req.on('finish', () => {
      finished = true;
      req.destroy();
      resolve({
        outcome: 'ambiguous',
        fullRequestWritten: true,
        transportError:
          'Producer lost response channel after writing its complete request',
      });
    });
    req.end(bytes);
  });
}

export function evidenceDirectory(value, run) {
  const parent = resolve(value ?? EVIDENCE_ROOT);
  assert.equal(
    parent,
    EVIDENCE_ROOT,
    'Only the authorized disposable evidence root is admitted',
  );
  assert.match(run, /^standard-[a-f0-9]+$/u);
  return join(parent, run);
}

export function collectorArguments({
  run,
  names,
  image,
  token,
  instanceId,
  opampUrl,
  scenario,
  ports = {},
  queueReadOnly = false,
}) {
  assert.ok(['default', 'overflow'].includes(scenario));
  const environment = {
    CLICKHOUSE_ENDPOINT: 'tcp://storage:9000',
    CLICKHOUSE_USER: 'proof',
    CLICKHOUSE_PASSWORD: '',
    HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE: 'default',
    HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA: 'false',
    OPAMP_SERVER_URL: opampUrl,
    OPAMP_AGENT_AUTH: token,
    OPAMP_AGENT_INSTANCE_ID: instanceId,
    CLICKSEC_AGENT_ROLE: 'gateway',
    CLICKSEC_COMPOSE_SERVICE: 'otel-collector',
    CLICKSEC_INGEST_BIND_GUARD: 'true',
    CLICKSEC_INGEST_HOST_IP: '127.0.0.1',
    OPAMP_TLS_INSECURE_SKIP_VERIFY: 'false',
    HYPERDX_LOG_LEVEL: 'info',
    OTEL_SUPERVISOR_LOGS: 'true',
  };
  // This is a distinct, explicitly reported supported environment scenario.
  // Default deliberately inherits every shipped queue/retry/batch setting.
  if (scenario === 'overflow')
    environment.CLICKSEC_STANDARD_QUEUE_CAPACITY_BYTES =
      String(OVERFLOW_CAPACITY);
  return [
    'run',
    '-d',
    '--pull=never',
    '--name',
    names.collector,
    '--label',
    `${OWNERSHIP_LABEL}=${run}`,
    '--network',
    names.network,
    '-p',
    `127.0.0.1:${ports.ingest ?? ''}:4318`,
    '-p',
    `127.0.0.1:${ports.health ?? ''}:13133`,
    '-p',
    `127.0.0.1:${ports.metrics ?? ''}:8888`,
    '--mount',
    `type=volume,src=${names.queue},dst=/var/lib/clicksec/queues/gateway${queueReadOnly ? ',readonly' : ''}`,
    '--mount',
    `type=volume,src=${names.supervisor},dst=/etc/otel/supervisor-data`,
    ...Object.entries(environment).flatMap(([key, value]) => [
      '-e',
      `${key}=${value}`,
    ]),
    image,
  ];
}

export function assertOwned(info, run) {
  assert.equal(
    (info.Config?.Labels ?? info.Labels)?.[OWNERSHIP_LABEL],
    run,
    'Refuse to mutate an unowned Docker resource',
  );
}

export async function removeOwnedResource(inspect, remove, kind, name, run) {
  let info;
  try {
    info = await inspect(kind, name);
  } catch (error) {
    if (
      /No such (?:object|container|volume|network)|not found/iu.test(
        error.message,
      )
    )
      return;
    throw error;
  }
  assertOwned(info, run);
  await remove(kind, name);
}

export function fixtureDataVolumes(names) {
  const volumes = [
    { service: 'ch', name: names.chData, target: '/var/lib/clickhouse' },
    { service: 'mongo', name: names.mongoData, target: '/data/db' },
    { service: 'mongo', name: names.mongoConfig, target: '/data/configdb' },
  ];
  assert.ok(
    volumes.every(
      value => typeof value.name === 'string' && value.name.length > 0,
    ),
  );
  assert.equal(new Set(volumes.map(value => value.name)).size, volumes.length);
  return volumes;
}

export async function createOwnedVolume(create, inspect, name, run) {
  await create('volume', name, [
    'volume',
    'create',
    '--label',
    `${OWNERSHIP_LABEL}=${run}`,
    name,
  ]);
  const info = await inspect('volume', name);
  assertOwned(info, run);
  return info;
}

export function fixtureVolumeArguments(volumes) {
  return volumes.flatMap(value => [
    '--mount',
    `type=volume,src=${value.name},dst=${value.target}`,
  ]);
}

export function assertDeclaredVolumesCovered(info, volumes) {
  for (const target of Object.keys(info.Config?.Volumes ?? {}))
    assert.ok(
      volumes.some(value => value.target === target),
      `Image-declared volume ${target} requires an explicitly owned fixture mount`,
    );
}

export function assertFixtureMounts(info, volumes) {
  const mounts = info.Mounts ?? [];
  assert.equal(
    mounts.length,
    volumes.length,
    'No anonymous or unowned fixture mounts',
  );
  for (const volume of volumes)
    assert.ok(
      mounts.some(
        value =>
          value.Type === 'volume' &&
          value.Name === volume.name &&
          value.Destination === volume.target &&
          value.RW === true,
      ),
      `Fixture must use the owned volume ${volume.name} at ${volume.target}`,
    );
}

// Same supported single-node replica-set prerequisite used by normal reference
// and CI deployment. Host-side drivers pin the loopback mapped endpoint rather
// than discovering the in-container member's otherwise unreachable address.
export function mongoReplicaFixture(run) {
  assert.match(run, /^standard-[a-f0-9]+$/u);
  const replicaSet = `${run}-rs`;
  const probeDatabase = `${run.replaceAll('-', '_')}_transaction_probe`;
  return {
    replicaSet,
    command: [
      'mongod',
      '--replSet',
      replicaSet,
      '--bind_ip_all',
      '--port',
      '27017',
    ],
    uri(port) {
      assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
      return `mongodb://127.0.0.1:${port}/${run.replaceAll('-', '_')}?replicaSet=${replicaSet}&directConnection=true`;
    },
    pingScript:
      'if (db.adminCommand({ping: 1}).ok !== 1) throw new Error("Mongo ping failed");',
    initializeScript: `const result = rs.initiate({_id: ${JSON.stringify(replicaSet)}, members: [{_id: 0, host: "127.0.0.1:27017"}]}); if (result.ok !== 1) throw new Error(JSON.stringify(result)); print(JSON.stringify(result));`,
    primaryScript: 'print(JSON.stringify(db.hello()));',
    transactionScript: `const probeDb = db.getSiblingDB(${JSON.stringify(probeDatabase)}); probeDb.createCollection("capability"); const session = db.getMongo().startSession(); try { const probe = session.getDatabase(${JSON.stringify(probeDatabase)}).capability; session.startTransaction(); probe.insertOne({_id: "must-abort"}); session.abortTransaction(); if (probe.countDocuments({_id: "must-abort"}) !== 0) throw new Error("Aborted transaction leaked a row"); print(JSON.stringify({transactionSupported: true, abortedRowAbsent: true, probeDatabase: ${JSON.stringify(probeDatabase)}})); } finally { session.endSession(); probeDb.dropDatabase(); }`,
  };
}

export function assertMongoPrimary(hello, replicaSet) {
  assert.equal(hello.ok, 1);
  assert.equal(
    hello.setName,
    replicaSet,
    "Mongo must use this run's owned replica set",
  );
  assert.equal(
    hello.isWritablePrimary,
    true,
    'Mongo must elect a writable primary before API startup',
  );
  assert.ok(
    Number.isInteger(hello.logicalSessionTimeoutMinutes) &&
      hello.logicalSessionTimeoutMinutes > 0,
    'Mongo replica set must support transaction sessions',
  );
  return hello;
}

export async function observeProductRequest(
  fetcher,
  url,
  options,
  expectedStatus,
  stage,
  transcript,
  redact,
  onResponse,
) {
  const endpoint = new URL(url);
  const started = process.hrtime.bigint();
  const record = {
    stage,
    method: options.method ?? 'GET',
    origin: endpoint.origin,
    path: endpoint.pathname,
    expectedStatus,
    status: null,
    startedAt: new Date().toISOString(),
    startedMonotonicNs: String(started),
  };
  transcript.push(record);
  try {
    const response = await fetcher(url, options);
    record.status = response.status;
    const text = await response.text();
    record.responseBytes = Buffer.byteLength(text);
    record.rateLimitHeaders = productRateLimitHeaders(response);
    if (response.status !== expectedStatus) record.responseBody = redact(text);
    onResponse?.(response);
    assert.equal(
      response.status,
      expectedStatus,
      `Product request failed ${response.status}: ${redact(text)}`,
    );
    const body = text ? JSON.parse(text) : null;
    record.outcome = 'completed';
    return { body, response };
  } catch (error) {
    if (record.status !== null) error.httpStatus = record.status;
    record.outcome = 'failed';
    record.errorName = error.name;
    record.error = redact(error.message);
    throw error;
  } finally {
    const completed = process.hrtime.bigint();
    record.completedAt = new Date().toISOString();
    record.completedMonotonicNs = String(completed);
    record.elapsedMs = Number(completed - started) / 1e6;
  }
}

export function isTerminalProductError(error) {
  return (
    error.terminalProofFailure === true ||
    (Number.isInteger(error.httpStatus) && error.httpStatus !== 429)
  );
}

export function productRateLimitHeaders(response) {
  return Object.fromEntries(
    [
      'retry-after',
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'ratelimit-policy',
    ].flatMap(name => {
      const value = response.headers.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );
}

export function createSearchPacer({
  now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)),
  transcript = [],
} = {}) {
  let nextAllowed = 0;
  let rateLimitedResponses = 0;
  const fail = message => {
    const error = new Error(message);
    error.terminalProofFailure = true;
    throw error;
  };
  return {
    async wait(deadline = now() + 120_000) {
      const waitMs = Math.max(0, nextAllowed - now());
      if (waitMs > 60_000 || now() + waitMs >= deadline)
        fail(
          'Product search pacing/Retry-After exceeds the unchanged bounded read deadline',
        );
      if (waitMs > 0) {
        transcript.push({
          kind: 'wait',
          at: now(),
          waitMs,
          rateLimitedResponses,
          deadline,
        });
        await sleep(waitMs);
      }
      nextAllowed = now() + SEARCH_POLL_INTERVAL_MS;
    },
    observe(response) {
      const headers = productRateLimitHeaders(response);
      transcript.push({
        kind: 'response',
        at: now(),
        status: response.status,
        headers,
      });
      if (response.status !== 429 && headers['ratelimit-remaining'] !== '0')
        return;
      if (response.status === 429 && ++rateLimitedResponses > 2)
        fail(
          'Finite proof search budget exhausted after two genuine HTTP429 responses',
        );
      const retryAfter = headers['retry-after'];
      const retryMs =
        retryAfter === undefined
          ? 0
          : /^\d+(?:\.\d+)?$/u.test(retryAfter)
            ? Number(retryAfter) * 1000
            : Math.max(0, Date.parse(retryAfter) - now());
      const resetMs = /^\d+(?:\.\d+)?$/u.test(headers['ratelimit-reset'] ?? '')
        ? Number(headers['ratelimit-reset']) * 1000
        : 0;
      const waitMs = Math.max(
        SEARCH_POLL_INTERVAL_MS,
        Number.isFinite(retryMs) ? retryMs : 0,
        resetMs,
        retryMs > 0 || resetMs > 0 ? 0 : 60_000,
      );
      transcript.push({
        kind: 'cooldown',
        at: now(),
        status: response.status,
        waitMs,
        headers,
        rateLimitedResponses,
      });
      nextAllowed = Math.max(nextAllowed, now() + waitMs);
    },
  };
}

export function assertCompleteRawRead(
  body,
  maxResults = PRODUCT_SEARCH_MAX_RESULTS,
) {
  assert.ok(
    Array.isArray(body?.data),
    'Successful raw product search must return physical rows',
  );
  assert.equal(
    body.rows,
    body.data.length,
    'Raw physical read must be complete',
  );
  assert.ok(
    body.data.length < maxResults,
    'Truncated accounting is not evidence',
  );
  return body;
}

const MONGO_COMMAND_NAMES = new Set([
  'aggregate',
  'count',
  'find',
  'insert',
  'update',
  'delete',
  'createIndexes',
  'listIndexes',
  'getMore',
  'hello',
  'ismaster',
  'create',
  'drop',
  'dropDatabase',
  'commitTransaction',
  'abortTransaction',
  'ping',
  'replSetInitiate',
  'replSetGetStatus',
  'serverStatus',
  'currentOp',
  'killCursors',
]);

export function mongoCurrentOpSummary(operations, database) {
  assert.ok(Array.isArray(operations));
  return operations.map(value => {
    const result = {
      commandName: MONGO_COMMAND_NAMES.has(value.commandName)
        ? value.commandName
        : 'other',
    };
    if (
      [
        'command',
        'query',
        'insert',
        'update',
        'remove',
        'getmore',
        'none',
      ].includes(value.op)
    )
      result.op = value.op;
    if (typeof value.ns === 'string')
      result.namespace =
        value.ns.startsWith(`${database}.`) &&
        /^[a-zA-Z0-9_.-]+$/u.test(value.ns)
          ? value.ns
          : '<other-private-fixture-namespace>';
    for (const key of ['active', 'waitingForLock'])
      if (typeof value[key] === 'boolean') result[key] = value[key];
    for (const key of ['secs_running', 'microsecs_running', 'numYields'])
      if (typeof value[key] === 'number' && Number.isFinite(value[key]))
        result[key] = value[key];
    return result;
  });
}

// Mongo's slow-query attrs can contain inserted password hashes/API keys. Never
// persist raw attrs, message interpolation, commands, sessions or documents.
export function mongoLogSummary(text) {
  let omittedUnstructuredLines = 0;
  const records = text
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        omittedUnstructuredLines++;
        return [];
      }
      const record = {};
      if (
        typeof value.t?.$date === 'string' &&
        /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/u.test(value.t.$date)
      )
        record.timestamp = value.t.$date;
      if (typeof value.id === 'number') record.id = value.id;
      if (typeof value.s === 'string' && /^[A-Z]$/u.test(value.s))
        record.severity = value.s;
      if (typeof value.c === 'string' && /^[A-Z_]{1,24}$/u.test(value.c))
        record.component = value.c;
      const message = typeof value.msg === 'string' ? value.msg : '';
      record.category = /[Ii]ndex/u.test(message)
        ? 'index'
        : /[Ss]low query/u.test(message)
          ? 'slow-query'
          : /[Cc]onnection/u.test(message)
            ? 'connection'
            : /[Rr]epli|[Ee]lect|[Pp]rimary/u.test(message)
              ? 'replication'
              : /[Ww]ired[Tt]iger|[Ss]torage/u.test(message)
                ? 'storage'
                : 'other';
      for (const key of [
        'durationMillis',
        'numIndexes',
        'numIndexesBefore',
        'numIndexesAfter',
        'keysExamined',
        'docsExamined',
        'nreturned',
        'numYields',
      ])
        if (
          typeof value.attr?.[key] === 'number' &&
          Number.isFinite(value.attr[key])
        )
          record[key] = value.attr[key];
      const commandName = Object.keys(value.attr?.command ?? {})[0];
      if (MONGO_COMMAND_NAMES.has(commandName))
        record.commandName = commandName;
      return [record];
    });
  return {
    source:
      'Genuine owned Mongo container log; allowlisted envelope/categories/timings only, raw attrs/messages/documents omitted',
    omittedUnstructuredLines,
    records,
  };
}

export function mongoDiagnosticScript() {
  return 'const operations = db.getSiblingDB("admin").aggregate([{$currentOp: {allUsers: false, idleConnections: false}}, {$project: {_id: 0, active: 1, op: 1, ns: 1, secs_running: 1, microsecs_running: 1, waitingForLock: 1, numYields: 1, commandName: {$arrayElemAt: [{$map: {input: {$objectToArray: {$ifNull: ["$command", {}]}}, as: "field", in: "$$field.k"}}, 0]}}}]).toArray(); print(JSON.stringify(operations));';
}

export function mongoClientDiagnosticSource(root, uri) {
  return `const {createRequire} = require('node:module'); const requireApi = createRequire(${JSON.stringify(join(root, 'packages/api/build/api-app.js'))}); (async () => { for (const moduleName of ['mongoose', 'connect-mongo']) { const requireDriver = createRequire(requireApi.resolve(moduleName)); const {MongoClient} = requireDriver('mongodb'); const client = new MongoClient(${JSON.stringify(uri)}, {serverSelectionTimeoutMS: 10000}); const started = process.hrtime.bigint(); let result = {client: moduleName, directConnection: client.options.directConnection, replicaSet: client.options.replicaSet, seedAddresses: client.options.hosts.map(String), database: client.options.dbName}; const report = () => { result.elapsedMs = Number(process.hrtime.bigint() - started) / 1e6; process.stdout.write(JSON.stringify(result) + '\\n'); }; try { result.phase = 'connect'; report(); await client.connect(); result.phase = 'hello'; report(); const hello = await client.db('admin').command({hello: 1}); Object.assign(result, {observedSetName: hello.setName, writablePrimary: hello.isWritablePrimary, advertisedAddresses: hello.hosts, advertisedMember: hello.me}); if (hello.setName !== client.options.replicaSet || hello.isWritablePrimary !== true) throw new Error('Owned replica identity/primary mismatch'); result.phase = 'ping'; report(); const ping = await client.db('admin').command({ping: 1}); result.ok = ping.ok; result.phase = 'team-count'; report(); result.teamCount = await client.db().collection('teams').countDocuments({}); result.phase = 'completed'; } catch (error) { result.errorName = error.name; result.errorCode = error.code; result.failed = true; process.exitCode = 1; } finally { result.elapsedMs = Number(process.hrtime.bigint() - started) / 1e6; await client.close(); process.stdout.write(JSON.stringify(result) + '\\n'); } } })().catch(error => { process.stderr.write(error.name + '\\n'); process.exitCode = 1; });`;
}

export function assertStandardImageCommand(info) {
  assert.deepEqual(
    info.Config?.Entrypoint,
    ['/entrypoint.sh', '/opampsupervisor'],
    'Normal shipped supervisor image ENTRYPOINT required',
  );
  assert.equal(
    info.Config.Cmd ?? null,
    null,
    'Normal shipped image must not supply a CMD override',
  );
}

// Fresh agents require the product's instance/role-bound enrollment credential;
// a team ingestion key authenticates only an already enrolled supervisor.
export async function issueSupervisorEnrollment(request, instanceUid) {
  assert.match(instanceUid, /^[a-f0-9]{32}$/u);
  const enrollment = await request(
    '/team/enrollment-tokens',
    {
      instanceUid,
      role: 'gateway',
      expiresInMinutes: 60,
    },
    'POST',
    201,
  );
  assert.equal(
    enrollment.instanceUid,
    instanceUid,
    'Enrollment must bind the real supervisor UID',
  );
  assert.equal(
    enrollment.role,
    'gateway',
    'Enrollment must bind the gateway role',
  );
  assert.ok(
    typeof enrollment.token === 'string' && enrollment.token.length > 0,
    'Product enrollment must return a private bootstrap credential',
  );
  assert.ok(
    enrollment.id,
    'Product enrollment must return its durable record ID',
  );
  return enrollment;
}

export function assertSupervisorStartupUid(logs, instanceUid) {
  const starts = logs.split('\n').flatMap(line => {
    try {
      const value = JSON.parse(line);
      return value.msg === 'Supervisor starting' ? [value] : [];
    } catch {
      return [];
    }
  });
  assert.ok(
    starts.length > 0,
    'Real supervisor startup log must report its persisted UID',
  );
  try {
    for (const start of starts) {
      assert.match(start.id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
      assert.equal(
        start.id.replaceAll('-', ''),
        instanceUid,
        'Actual persisted supervisor UID must match issued enrollment binding',
      );
    }
  } catch (error) {
    // Absent startup is expected briefly after docker run; a reported wrong UID is not.
    error.terminalProofFailure = true;
    throw error;
  }
  return {
    instanceUid,
    reportedUuid: starts.at(-1).id,
    source:
      'Actual packaged supervisor startup log (persistentState.InstanceID)',
  };
}

export function assertAppliedAgent(body, instanceId, role = 'gateway') {
  const agent = body.data?.find(value => value.instanceUid === instanceId);
  assert.ok(agent, 'Actual product inventory must contain the supervisor');
  assert.equal(agent.role, role);
  assert.equal(agent.remoteConfigStatus?.status, 'APPLIED');
  assert.ok(agent.offeredHash, 'API must offer a remote config hash');
  assert.equal(
    agent.reportedHash,
    agent.offeredHash,
    'Supervisor must acknowledge the API offer',
  );
  assert.equal(
    agent.healthProof,
    'current',
    'Applied config needs current collector health',
  );
  return agent;
}

// Preserve Docker's nanosecond birth boundary rather than rounding it down to milliseconds.
function instantNs(value) {
  assert.equal(
    typeof value,
    'string',
    'Receipt timestamp must be an ISO instant',
  );
  const match =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/u.exec(value);
  assert.ok(match, 'Receipt timestamp must be an ISO instant');
  const seconds = Date.parse(`${match[1]}Z`);
  assert.ok(
    Number.isFinite(seconds) && seconds > 0,
    'Receipt timestamp must be valid',
  );
  assert.equal(
    new Date(seconds).toISOString().slice(0, 19),
    match[1],
    'Receipt timestamp must not normalize an invalid calendar date',
  );
  return BigInt(seconds) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

// Negative startup observations may legitimately be exited. Identity/birth evidence
// is still mandatory; this guard alone never certifies successful readiness.
export function assertCollectorIdentityBirth(info, generation, run) {
  try {
    assertOwned(info, run);
    assert.match(generation.id, /^[a-f0-9]{64}$/u);
    assert.equal(
      info.Id,
      generation.id,
      'Readiness must refer to the same owned container ID',
    );
    instantNs(generation.startedAt);
    assert.equal(
      info.State?.StartedAt,
      generation.startedAt,
      'Container birth must not change during readiness',
    );
  } catch (error) {
    error.terminalProofFailure = true;
    throw error;
  }
  return generation;
}

export function assertCollectorGeneration(info, generation, run) {
  assertCollectorIdentityBirth(info, generation, run);
  try {
    assert.equal(
      info.State?.Running,
      true,
      'The actual generation must still be running',
    );
    assert.equal(info.State?.Paused, false);
    assert.equal(info.State?.Restarting, false);
  } catch (error) {
    error.terminalProofFailure = true;
    throw error;
  }
  return generation;
}

export function assertFreshAppliedAgent(
  body,
  instanceId,
  generation,
  role = 'gateway',
) {
  const agent = assertAppliedAgent(body, instanceId, role);
  assert.equal(
    agent.health?.healthy,
    true,
    'New generation needs a positive actual health report',
  );
  assert.equal(agent.freshness, 'fresh');
  const birth = instantNs(generation.startedAt);
  const seen = instantNs(agent.lastSeen);
  const health = instantNs(agent.health.reportedAt);
  assert.ok(seen > birth, 'API contact must be after this container birth');
  assert.ok(
    health > birth,
    'Health report must be after this container birth, not cached health',
  );
  assert.ok(
    seen >= health,
    'API contact must include or follow the fresh health report',
  );
  return agent;
}

export function assertCollectorReceipt({
  info,
  generation,
  run,
  logs,
  body,
  instanceId,
  childHealthy,
}) {
  assertCollectorGeneration(info, generation, run);
  const startup = assertSupervisorStartupUid(logs, instanceId);
  const agent = assertFreshAppliedAgent(body, instanceId, generation);
  assert.equal(
    childHealthy,
    true,
    'This generation must have a live healthy Collector child',
  );
  return { generation, startup, agent, childHealthy };
}

export function queueMetrics(text) {
  return text
    .split('\n')
    .filter(
      line =>
        /^otelcol_exporter_(?:queue_(?:size|capacity)|(?:enqueue|send)_failed_log_records|sent_log_records)(?:\{|\s)/u.test(
          line,
        ) && /exporter="clickhouse"/u.test(line),
    );
}

export function assertQueueCapacity(text, scenario) {
  const expected =
    scenario === 'default' ? DEFAULT_CAPACITY : OVERFLOW_CAPACITY;
  const lines = queueMetrics(text).filter(line =>
    /^otelcol_exporter_queue_capacity(?:\{|\s)/u.test(line),
  );
  assert.ok(lines.length > 0, 'Persistent exporter must expose queue capacity');
  assert.ok(
    lines.every(line => Number(line.trim().split(/\s+/u).at(-1)) === expected),
    'Queue capacity must match the declared default/override scenario',
  );
  return queueMetrics(text);
}

// Docker exposes stdout/stderr separately. Never concatenate partial records
// across channels or trim off the framing needed by the strict retry parser.
export async function captureDockerLogs(execute, args, redact) {
  assert.equal(
    args[0],
    'logs',
    'Log capture must invoke the actual Docker logs command',
  );
  try {
    const result = await execute('docker', args, {
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(typeof result.stdout, 'string');
    assert.equal(typeof result.stderr, 'string');
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = new Error(redact(error.message));
    failure.terminalProofFailure = true;
    throw failure;
  }
}

// Legacy combined artifacts are diagnostic only; acceptance parses raw channels.
export function joinDockerLogStreams({ stdout, stderr }) {
  return (
    stdout + (stdout && stderr && !stdout.endsWith('\n') ? '\n' : '') + stderr
  );
}

export function completeClickhouseLogRetries(logs) {
  const streams = typeof logs === 'string' ? { combined: logs } : logs;
  const records = [];
  for (const [stream, text] of Object.entries(streams)) {
    assert.equal(typeof text, 'string');
    // A capture ending midway through a record is not a complete framed line.
    const lines = text.split('\n').slice(0, -1);
    for (let i = 0; i < lines.length; i++) {
      let record;
      try {
        record = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (!record || Array.isArray(record) || typeof record !== 'object')
        continue;
      if (
        record.msg !==
          'Exporting failed. Will retry the request after interval.' ||
        record['otelcol.component.id'] !== 'clickhouse' ||
        record['otelcol.component.kind'] !== 'exporter' ||
        record['otelcol.signal'] !== 'logs' ||
        typeof record.caller !== 'string' ||
        !/^internal\/retry_sender\.go:\d+$/u.test(record.caller) ||
        typeof record.error !== 'string' ||
        !record.error ||
        typeof record.interval !== 'string' ||
        !/^\d+(?:\.\d+)?s$/u.test(record.interval) ||
        !Number.isFinite(Number(record.interval.slice(0, -1))) ||
        Number(record.interval.slice(0, -1)) <= 0
      )
        continue;
      try {
        instantNs(record.ts);
      } catch {
        continue;
      }
      records.push({
        stream,
        line: i + 1,
        timestamp: record.ts,
        componentId: record['otelcol.component.id'],
        signal: record['otelcol.signal'],
        caller: record.caller,
        interval: record.interval,
      });
    }
  }
  return records;
}

export function sampleProofClock({
  monotonic = () => process.hrtime.bigint(),
  wall = () => new Date().toISOString(),
} = {}) {
  const beforeNs = String(monotonic());
  const wallAt = wall();
  const afterNs = String(monotonic());
  return { wallAt, beforeNs, afterNs };
}

function clockOffsetRange(sample) {
  assert.ok(sample && typeof sample === 'object', 'Clock sample must exist');
  assert.match(
    sample.wallAt,
    /\.\d{3}Z$/u,
    'Clock sample uses actual millisecond Date precision',
  );
  assert.match(sample.beforeNs, /^\d+$/u);
  assert.match(sample.afterNs, /^\d+$/u);
  const wall = instantNs(sample.wallAt);
  const before = BigInt(sample.beforeNs);
  const after = BigInt(sample.afterNs);
  assert.ok(
    after >= before,
    'Clock sampling must have a valid monotonic bracket',
  );
  // Date is truncated to milliseconds. Bound offset solely by that precision
  // and the actual before/after bracket, not an arbitrary drift allowance.
  return {
    lower: wall - after,
    upper: wall + 1_000_000n - before,
    before,
    after,
  };
}

export function createOutageClockMonitor(firstSample) {
  let range;
  try {
    range = clockOffsetRange(firstSample);
  } catch (error) {
    error.terminalProofFailure = true;
    throw error;
  }
  const firstAfter = range.after;
  let previousAfter = firstAfter;
  return {
    observe(sample) {
      try {
        const next = clockOffsetRange(sample);
        assert.ok(
          next.before >= previousAfter,
          'Clock observations must be monotonically ordered',
        );
        const lower = next.lower > range.lower ? next.lower : range.lower;
        const upper = next.upper < range.upper ? next.upper : range.upper;
        assert.ok(
          lower < upper,
          'Fixture wall/monotonic clock discontinuity; retry cutoff evidence is invalid',
        );
        range = { lower, upper };
        previousAfter = next.after;
        return {
          elapsedMonotonicNs: String(next.after - firstAfter),
          offsetLowerNs: String(lower),
          offsetUpperNs: String(upper),
          semantics:
            'Common realtime-minus-monotonic offset at sampled instants; does not certify unsampled instants',
        };
      } catch (error) {
        error.terminalProofFailure = true;
        throw error;
      }
    },
  };
}

export function assertLogsRetryAfterExpiry(logs, firstAcceptedAt, observedAt) {
  const first = instantNs(firstAcceptedAt);
  const observed = instantNs(observedAt);
  const threshold = first + 300_000_000_000n;
  assert.ok(
    observed > threshold,
    'Observation must be after outage ACK plus300 seconds',
  );
  const records = completeClickhouseLogRetries(logs).filter(record => {
    const timestamp = instantNs(record.timestamp);
    return timestamp > threshold && timestamp <= observed;
  });
  assert.ok(
    records.length > 0,
    'Need a complete ClickHouse logs failed-export/retry decision strictly after outage ACK plus300 seconds',
  );
  return {
    firstAcceptedAt,
    afterMs: 300_000,
    observedAt,
    records,
    semantics:
      'Outage ACK-relative complete ClickHouse logs-signal failure/retry-decision announcements; not direct attempt-start instrumentation or uninterrupted per-request loop age',
  };
}

export function retryEvidence(metrics, logs) {
  const values = metrics
    .split('\n')
    .filter(
      line =>
        /^otelcol_exporter_send_failed_log_records(?:_total)?(?:\{|\s)/u.test(
          line,
        ) && /exporter="clickhouse"/u.test(line),
    );
  return {
    failedLogRecords: values.reduce(
      (sum, line) => sum + Number(line.trim().split(/\s+/u).at(-1)),
      0,
    ),
    failureMetricPresent: values.length > 0,
    // Retain the existing field name; it counts validated retry-decision records,
    // not independently instrumented network attempt starts.
    retryLogAttempts: completeClickhouseLogRetries(logs).length,
  };
}

export function assertStorageStartupFailure(logs) {
  assert.match(
    logs,
    /file_storage|file storage|storage\/standard/iu,
    'Failure must identify persistent storage',
  );
  assert.match(
    logs,
    /read-only file system|permission denied|operation not permitted/iu,
    'Read-only queue must expose an explicit startup/storage error',
  );
}

// No metric polling, filesystem inspection or arbitrary delay between ACK and kill.
export async function acknowledgeThenKill(send, kill) {
  const attempt = await send();
  assert.equal(
    attempt.outcome,
    'accepted',
    'Hard-kill probe needs an unambiguous ACK',
  );
  const killRequestedAt = process.hrtime.bigint();
  await kill();
  const killCompletedAt = process.hrtime.bigint();
  const ackAt = BigInt(attempt.completedMonotonicNs);
  assert.ok(
    killRequestedAt - ackAt <= 100_000_000n,
    'Kill must be requested within100ms of producer ACK',
  );
  assert.ok(
    killCompletedAt - ackAt <= 5_000_000_000n,
    'Docker must complete immediate SIGKILL within5s of ACK',
  );
  return {
    id: attempt.id,
    ackMonotonicNs: attempt.completedMonotonicNs,
    killRequestedMonotonicNs: String(killRequestedAt),
    killCompletedMonotonicNs: String(killCompletedAt),
    ackToKillCompletedNs: String(killCompletedAt - ackAt),
    ackToKillRequestNs: String(
      killRequestedAt - BigInt(attempt.completedMonotonicNs),
    ),
  };
}
