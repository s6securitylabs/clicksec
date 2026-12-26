#!/usr/bin/env node
// Opt-in local proof: owns every service it creates and never inserts log rows.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  eventPayload,
  verifyAccounting,
} from './packaged-collector-accounting.mjs';
import { port, stop } from './managed-team-proof-runtime.mjs';
import {
  assertOtlpAccepted,
  drainCleanup,
  executeDocker,
  sourceIdentity,
  verifyApiArtifacts,
} from './packaged-collector-runtime.mjs';
import {
  verifyCandidateSources,
  verifyCandidateTopology,
} from '../ci/clicksec-isolated-candidate.mjs';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const label = 'io.clicksec.packaged-proof';
const run = `collector-${randomBytes(8).toString('hex')}`;
const image = process.env.CLICKSEC_PACKAGED_COLLECTOR_IMAGE;
const output = resolve(process.env.CLICKSEC_COLLECTOR_PROOF_OUTPUT ?? '');
assert.equal(process.env.CLICKSEC_COLLECTOR_PROOF_ISOLATED, '1');
assert.match(
  image ?? '',
  /^sha256:[a-f0-9]{64}$/u,
  'Use an immutable locally built package image ID',
);
assert.ok(
  process.env.CLICKSEC_COLLECTOR_PROOF_OUTPUT,
  'New private evidence directory required',
);
await mkdir(output, { mode: 0o700 });
const docker = async (...args) => {
  if (interrupted && !cleaning)
    throw new Error(`Proof interrupted by ${interrupted}`);
  return executeDocker(execute, args, redact);
};
const save = (name, data) =>
  writeFile(join(output, name), JSON.stringify(data, null, 2) + '\n', {
    mode: 0o600,
  });
const names = {
  ch: `${run}-ch`,
  mongo: `${run}-mongo`,
  collector: `${run}-collector`,
  network: `${run}-net`,
  queue: `${run}-queue`,
};
const created = [];
// Empty saved connection credentials are an explicit product-supported path.
// This fresh private storage fixture does not exercise the held recipient-keystore lane.
const chPassword = '';
const secrets = [
  randomBytes(24).toString('hex'),
  `LocalProof#Aa1${randomBytes(16).toString('hex')}`,
];
const [ingestToken, password] = secrets;
const redact = text =>
  secrets.reduce(
    (value, secret) => value.replaceAll(secret, '<private-proof-secret>'),
    text,
  );
let api;
let manifest;
let result;
let apiOutput = '';
let paused = false;
let interrupted;
let cleaning = false;
const handleSignal = signal => {
  interrupted = signal;
};
const onInt = () => handleSignal('SIGINT');
const onTerm = () => handleSignal('SIGTERM');
process.on('SIGINT', onInt);
process.on('SIGTERM', onTerm);
const boundedFetch = (url, options = {}) =>
  fetch(url, { signal: AbortSignal.timeout(10_000), ...options });
const transcript = [];
const waitFor = async (predicate, description, timeout = 90_000) => {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    if (interrupted) throw new Error(`Proof interrupted by ${interrupted}`);
    try {
      if (await predicate()) return;
    } catch (error) {
      last = error.message;
    }
    await new Promise(done => setTimeout(done, 250));
  }
  throw new Error(`${description}: ${last ?? 'deadline exceeded'}`);
};
const mappedPort = async (name, target) =>
  Number((await docker('port', name, target)).split(':').at(-1));
const inspect = async name => JSON.parse(await docker('inspect', name))[0];
const owned = async name =>
  assert.equal(
    (await inspect(name)).Config.Labels[label],
    run,
    'Refuse to mutate an unowned container',
  );
const jsonRequest = async (url, options = {}) => {
  const response = await boundedFetch(url, {
    ...options,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  assert.equal(
    response.status,
    200,
    `Product request failed: ${response.status} ${text}`,
  );
  return { body: text ? JSON.parse(text) : null, response };
};
try {
  manifest = JSON.parse(
    await readFile(join(root, '.clicksec-candidate-manifest.json'), 'utf8'),
  );
  verifyCandidateSources(root, manifest);
  verifyCandidateTopology(root, manifest.topology);
  const artifactRecord = JSON.parse(
    await readFile(process.env.CLICKSEC_COLLECTOR_PROOF_API_ARTIFACTS, 'utf8'),
  );
  await verifyApiArtifacts(root, manifest, artifactRecord);
  const packageIdentity = sourceIdentity(manifest.entries, 'package');
  assert.equal(
    JSON.parse(await docker('image', 'inspect', image))[0].Config.Labels[
      'io.clicksec.packaged-proof.source'
    ],
    packageIdentity,
    'Collector package image must be bound to these frozen package sources',
  );
  await save('candidate.json', {
    head: manifest.head,
    entries: manifest.entries,
    packageIdentity,
    apiArtifactRecord: artifactRecord,
  });
  await save('images.json', {
    collector: JSON.parse(await docker('image', 'inspect', image))[0].Id,
    clickhouse: JSON.parse(
      await docker(
        'image',
        'inspect',
        'clickhouse/clickhouse-server@sha256:fa394da808cc53f76d0344429421d6c422a6ee85fe7450135c0e3cff4df9bcbb',
      ),
    )[0].Id,
    mongo: JSON.parse(
      await docker(
        'image',
        'inspect',
        'mongo@sha256:3b6c281e1c0825d34b28e503b0bc97174132a283eeb79d402bd3893944cf9fd7',
      ),
    )[0].Id,
  });
  created.push(['network', names.network]);
  await docker(
    'network',
    'create',
    '--label',
    `${label}=${run}`,
    names.network,
  );
  created.push(['volume', names.queue]);
  await docker('volume', 'create', '--label', `${label}=${run}`, names.queue);
  for (const [name, args] of [
    [
      names.ch,
      [
        '--network-alias',
        'storage',
        '-p',
        '127.0.0.1::8123',
        '-e',
        'CLICKHOUSE_USER=proof',
        '-e',
        `CLICKHOUSE_PASSWORD=${chPassword}`,
        '-e',
        'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',
        'clickhouse/clickhouse-server@sha256:fa394da808cc53f76d0344429421d6c422a6ee85fe7450135c0e3cff4df9bcbb',
      ],
    ],
    [
      names.mongo,
      [
        '-p',
        '127.0.0.1::27017',
        'mongo@sha256:3b6c281e1c0825d34b28e503b0bc97174132a283eeb79d402bd3893944cf9fd7',
      ],
    ],
  ]) {
    created.push(['container', name]);
    await docker(
      'run',
      '-d',
      '--pull=never',
      '--name',
      name,
      '--label',
      `${label}=${run}`,
      '--network',
      names.network,
      ...args,
    );
  }
  const chPort = await mappedPort(names.ch, '8123/tcp');
  const mongoPort = await mappedPort(names.mongo, '27017/tcp');
  await waitFor(
    async () => (await boundedFetch(`http://127.0.0.1:${chPort}/ping`)).ok,
    'ClickHouse readiness',
  );
  const config = {
    extensions: {
      'file_storage/proof': { directory: '/var/lib/clicksec/queues/gateway' },
    },
    exporters: {
      clickhouse: {
        async_insert: false,
        sending_queue: {
          enabled: true,
          storage: 'file_storage/proof',
          queue_size: 1000,
          num_consumers: 1,
        },
        retry_on_failure: {
          enabled: true,
          initial_interval: '1s',
          max_interval: '2s',
          max_elapsed_time: '0s',
        },
      },
    },
    service: {
      extensions: [
        'health_check',
        'bearertokenauth/hyperdx',
        'file_storage/standard',
        'file_storage/proof',
      ],
    },
  };
  const configPath = join(output, 'queue-config.json');
  await writeFile(configPath, JSON.stringify(config), { mode: 0o644 });
  const createCollector = async () => {
    if (!created.some(([, name]) => name === names.collector))
      created.push(['container', names.collector]);
    await docker(
      'run',
      '-d',
      '--pull=never',
      '--name',
      names.collector,
      '--label',
      `${label}=${run}`,
      '--network',
      names.network,
      '-p',
      '127.0.0.1::4318',
      '-p',
      '127.0.0.1::13133',
      '-p',
      '127.0.0.1::8888',
      '--mount',
      `type=volume,src=${names.queue},dst=/var/lib/clicksec/queues/gateway`,
      '--mount',
      `type=bind,src=${configPath},dst=/proof/queue-config.json,readonly`,
      '-e',
      'CLICKHOUSE_ENDPOINT=tcp://storage:9000',
      '-e',
      'CLICKHOUSE_USER=proof',
      '-e',
      `CLICKHOUSE_PASSWORD=${chPassword}`,
      '-e',
      'HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE=default',
      '-e',
      `OTLP_AUTH_TOKEN=${ingestToken}`,
      '-e',
      'CUSTOM_OTELCOL_CONFIG_FILE=/proof/queue-config.json',
      '-e',
      'HYPERDX_LOG_LEVEL=info',
      '-e',
      'HYPERDX_OTEL_BATCH_TIMEOUT=100ms',
      image,
    );
    const health = await mappedPort(names.collector, '13133/tcp');
    await waitFor(
      async () => (await boundedFetch(`http://127.0.0.1:${health}/`)).ok,
      'Packaged collector readiness',
    );
    return {
      ingest: await mappedPort(names.collector, '4318/tcp'),
      metrics: await mappedPort(names.collector, '8888/tcp'),
      id: (await inspect(names.collector)).Id,
    };
  };
  let collector = await createCollector();
  const apiPort = await port();
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  // Only rebind the fixture's HTTP listeners; execute the built product unchanged.
  const loopbackStart = `const http = require('node:http'); const original = http.Server.prototype.listen; http.Server.prototype.listen = function(port, ...args) { return original.call(this, port, '127.0.0.1', ...args); }; require(${JSON.stringify(join(root, 'packages/api/build/index.js'))});`;
  const sessionSecret = randomBytes(32).toString('hex');
  secrets.push(sessionSecret);
  api = spawn(process.execPath, ['-e', loopbackStart], {
    env: {
      PATH: process.env.PATH,
      NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
      NODE_ENV: 'test',
      PORT: String(apiPort),
      OPAMP_PORT: String(await port()),
      MONGO_URI: `mongodb://127.0.0.1:${mongoPort}/${run.replaceAll('-', '_')}`,
      EXPRESS_SESSION_SECRET: sessionSecret,
      USAGE_STATS_ENABLED: 'false',
      RUN_SCHEDULED_TASKS_EXTERNALLY: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout.on('data', data => {
    apiOutput += data;
  });
  api.stderr.on('data', data => {
    apiOutput += data;
  });
  await waitFor(
    async () =>
      api.exitCode === null && (await boundedFetch(`${apiUrl}/health`)).ok,
    'Product API readiness',
  );
  const registration = await jsonRequest(`${apiUrl}/register/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `${run}@example.invalid`,
      password,
      confirmPassword: password,
    }),
  });
  const cookie = registration.response.headers.get('set-cookie').split(';')[0];
  const request = (path, body, method = 'POST') =>
    jsonRequest(`${apiUrl}${path}`, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const connection = await request('/connections', {
    name: run,
    host: `http://127.0.0.1:${chPort}`,
    username: 'proof',
    password: chPassword,
  });
  const connectionId = connection.body.id;
  const source = await request('/sources', {
    name: run,
    kind: 'log',
    connection: connectionId,
    from: { databaseName: 'default', tableName: 'otel_logs' },
    timestampValueExpression: 'Timestamp',
    defaultTableSelectExpression: 'Timestamp,Body,ServiceName,LogAttributes',
    bodyExpression: 'Body',
    serviceNameExpression: 'ServiceName',
  });
  const sourceId = source.body.id;
  assert.ok(
    connectionId && sourceId,
    'Normal public Connection/Source creation must return IDs',
  );
  const searchBody = {
    sourceId,
    startTime: new Date(Date.now() - 3 * 3600_000).toISOString(),
    endTime: new Date(Date.now() + 60_000).toISOString(),
    where: `LogAttributes['proof.run']='${run}'`,
    whereLanguage: 'sql',
    select:
      "LogAttributes['proof.event_id'] AS event_id, Body AS body, toString(toUnixTimestamp64Nano(Timestamp)) AS event_ns, LogAttributes['clicksec.team_id'] AS trusted_team, LogAttributes['clicksec.event_id'] AS trusted_event, LogAttributes['clicksec.replay_command_id'] AS replay_command",
    maxResults: 100,
  };
  const profile = (await request('/me', undefined, 'GET')).body;
  assert.ok(
    profile.accessKey,
    'Normal registration must publish product search access',
  );
  secrets.push(profile.accessKey, cookie);
  const search = async () =>
    (
      await jsonRequest(`${apiUrl}/api/v2/search`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${profile.accessKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(searchBody),
      })
    ).body;
  const now = BigInt(Date.now()) * 1_000_000n;
  const times = {
    first: String(now),
    late: String(now - 2n * 3600n * 1_000_000_000n),
    replay: String(now + 1n),
    queued: String(now + 2n),
    after: String(now + 3n),
    refused: String(now + 4n),
  };
  const send = async (id, token = ingestToken) => {
    const payload = eventPayload(run, id, times[id]);
    const response = await boundedFetch(
      `http://127.0.0.1:${collector.ingest}/v1/logs`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token === null ? {} : { authorization: token }),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const body = await response.text();
    transcript.push({
      id,
      time: times[id],
      authenticated: token === ingestToken,
      status: response.status,
      response: body,
    });
    if (token === ingestToken) {
      assert.equal(response.status, 200);
      assertOtlpAccepted(JSON.parse(body || '{}'));
    } else
      assert.ok(
        [401, 403].includes(response.status),
        'Unauthenticated/incorrect token must fail closed',
      );
  };
  await send('refused', null);
  await send('refused', 'wrong-local-token');
  for (const id of ['first', 'late', 'replay', 'replay']) await send(id);
  const expected = {
    first: { count: 1, time: times.first },
    late: { count: 1, time: times.late },
    replay: { count: 2, time: times.replay },
  };
  const snapshot = async name => {
    let body;
    await waitFor(async () => {
      body = await search();
      verifyAccounting(body.data, run, expected);
      return true;
    }, `Exact product readback ${name}`);
    assert.equal(body.rows, body.data.length);
    await save(`${name}.json`, body);
  };
  await snapshot('before-restart');
  await owned(names.ch);
  await docker('pause', names.ch);
  paused = true;
  await send('queued');
  let metrics;
  await waitFor(async () => {
    metrics = await (
      await boundedFetch(`http://127.0.0.1:${collector.metrics}/metrics`, {
        signal: AbortSignal.timeout(3000),
      })
    ).text();
    return metrics
      .split('\n')
      .some(
        line =>
          /^otelcol_exporter_queue_size\{/.test(line) &&
          /exporter="clickhouse"/.test(line) &&
          Number(line.split(' ').at(-1)) >= 1,
      );
  }, 'Durable queue must contain acknowledged log before hard restart');
  await writeFile(join(output, 'queued-metrics.txt'), metrics, { mode: 0o600 });
  const previous = collector;
  await owned(names.collector);
  await docker('kill', '--signal=KILL', names.collector);
  await save('hard-exit.json', {
    id: previous.id,
    state: (await inspect(names.collector)).State,
  });
  await writeFile(
    join(output, 'collector-before.log'),
    redact(await docker('logs', names.collector)),
    { mode: 0o600 },
  );
  await docker('rm', names.collector);
  // Schema migrations require storage; queued state remains in the private volume.
  await docker('unpause', names.ch);
  paused = false;
  collector = await createCollector();
  assert.notEqual(
    collector.id,
    previous.id,
    'Restart must recreate the packaged collector, not query a fixture',
  );
  expected.queued = { count: 1, time: times.queued };
  await snapshot('after-restart');
  await send('after');
  expected.after = { count: 1, time: times.after };
  await snapshot('new-after-restart');
  await new Promise(done => setTimeout(done, 3000));
  await snapshot('settled-accounting');
  // Populated product search must refuse an unauthenticated caller.
  const denied = await boundedFetch(`${apiUrl}/api/v2/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(searchBody),
  });
  assert.ok([401, 403].includes(denied.status));
  assert.ok(!interrupted, `Proof interrupted by ${interrupted}`);
  result = {
    run,
    sourceId,
    connectionId,
    originalContainer: previous.id,
    restartedContainer: collector.id,
    expected,
    physicalRows: 6,
    uniqueProducerIds: 5,
    replayDuplicates: 1,
    refusedRequests: 2,
    unauthenticatedSearchStatus: denied.status,
    fixture:
      'real generated OTLP via packaged standalone entrypoint, persistent export queue, real ClickHouse and authenticated product search; not OpAMP/fleet or exactly-once proof',
  };
} finally {
  cleaning = true;
  const cleanupResource = async (kind, name) => {
    let state;
    try {
      state = JSON.parse(await docker(kind, 'inspect', name))[0];
    } catch (error) {
      if (
        /No such (?:object|container|network|volume)|no such (?:object|container|network|volume)/u.test(
          error.message,
        )
      )
        return;
      throw error;
    }
    assert.equal(
      kind === 'container' ? state.Config.Labels[label] : state.Labels[label],
      run,
      'Refuse to clean an unowned resource',
    );
    if (kind === 'container') {
      await drainCleanup([
        async () =>
          writeFile(
            join(
              output,
              `${name.endsWith('-collector') ? 'collector-after' : name.endsWith('-ch') ? 'clickhouse' : 'mongo'}.log`,
            ),
            redact(await docker('logs', name)),
            { mode: 0o600 },
          ),
        async () => docker('rm', '-f', '-v', name),
      ]);
    } else await docker(kind, 'rm', name);
  };
  try {
    await drainCleanup([
      async () => save('transport.json', transcript),
      async () => {
        if (api) await stop(api);
      },
      async () =>
        writeFile(join(output, 'api.log'), redact(apiOutput), { mode: 0o600 }),
      async () => {
        if (paused) {
          await owned(names.ch);
          await docker('unpause', names.ch);
        }
      },
      ...[...created].reverse().map(
        ([kind, name]) =>
          async () =>
            cleanupResource(kind, name),
      ),
      async () => {
        if (manifest) {
          verifyCandidateSources(root, manifest);
          verifyCandidateTopology(root, manifest.topology);
        }
      },
    ]);
    await save('cleanup.json', {
      completed: true,
      interrupted: interrupted ?? null,
      resources: created,
    });
    if (result && !interrupted)
      await save('result.json', { ...result, passed: true });
  } finally {
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
  }
}
assert.ok(!interrupted, `Proof interrupted by ${interrupted}`);
process.stdout.write(
  `PASS ${run}: 6 physical rows / 5 producer IDs; late + replay + durable queued hard restart + authenticated search\n`,
);
