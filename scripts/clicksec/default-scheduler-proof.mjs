#!/usr/bin/env node
// Real clock proof through the unchanged supported packaged installer.
// Automatic delivery and explicit manual idempotency controls are recorded separately.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { digest } from './packaged-collector-runtime.mjs';
import { verifyCandidateSources } from '../ci/clicksec-isolated-candidate.mjs';
import {
  createIntegratedProducer,
  integratedSearchDefinition,
} from './integrated-release-accounting.mjs';
import {
  producerEvent,
  reconcileProducer,
} from './standard-collector-accounting.mjs';
import {
  producerAttempt,
  assertAppSourceBinding,
} from './packaged-installation-runtime.mjs';

assert.ok(
  process.argv[2] && process.argv[3] && process.argv[4],
  'Usage: default-scheduler-proof <frozen-source> <new-evidence> <sealed-bundle>',
);
const root = resolve(process.argv[2]),
  output = resolve(process.argv[3]);
await mkdir(output, { mode: 0o700 });
const manifest = JSON.parse(
  await readFile(join(root, '.clicksec-candidate-manifest.json')),
);
verifyCandidateSources(root, manifest);
const copiedArtifact = resolve(process.argv[4]);
const bundle = JSON.parse(
  await readFile(join(copiedArtifact, 'manifest.json')),
);
const pin = digest(await readFile(join(copiedArtifact, 'SHA256SUMS')));
assert.equal(bundle.release.revision, manifest.head);
const packaged = JSON.parse(
  await readFile(join(copiedArtifact, 'source-manifest.json')),
);
assert.deepEqual(packaged.entries, manifest.entries);
const run = `standard-${randomBytes(8).toString('hex')}`;
const project = `clicksec-installation-${run.slice('standard-'.length)}`;
const target = join(output, 'installation');
const password = `LocalProof#Aa1${randomBytes(16).toString('hex')}`;
const nonce = randomBytes(32).toString('hex');
const secrets = [password, nonce];
const redact = value =>
  secrets
    .filter(Boolean)
    .flatMap(secret => [
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret).toString('base64'),
    ])
    .reduce(
      (text, secret) => text.replaceAll(secret, '<private-fixture-value>'),
      String(value),
    );
const save = (name, value) =>
  writeFile(join(output, name), redact(JSON.stringify(value, null, 2)) + '\n', {
    mode: 0o600,
  });
const runnerBytes = await readFile(new URL(import.meta.url));
await save('runner-binding.json', {
  sha256: digest(runnerBytes),
  source: import.meta.url,
  sourceHead: manifest.head,
  packagePin: pin,
});
const cleanEnv = {
  PATH: process.env.PATH,
  HOME: output,
  DOTENV_CONFIG_PATH: '/dev/null',
  PLAYWRIGHT_BROWSERS_PATH:
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    `${process.env.HOME}/.cache/ms-playwright`,
};
const commands = [],
  attempts = [],
  events = new Map(),
  receipts = [],
  actions = [],
  tasks = [];
let receiver,
  failure,
  installed = false,
  result,
  cookie,
  accessKey,
  source,
  connection,
  team,
  ports,
  triggerBoundary;
const sleep = ms => new Promise(done => setTimeout(done, ms));
// Generic webhooks expose rendered bodies. Recovery bodies omit numeric values.
const assertPayloadStatistic = (payload, count) => {
  if (payload.state === 'OK') {
    assert.match(payload.body, /^The alert has been resolved\./m);
    return;
  }
  assert.equal(payload.state, 'ALERT');
  const match = /^([0-9]+) lines found, which /m.exec(payload.body);
  assert.ok(match, 'Saved-search trigger body must contain its statistic');
  assert.equal(Number(match[1]), count);
};
const command = async (program, args, stdin) => {
  const record = { program, args, startedAt: new Date().toISOString() };
  commands.push(record);
  let stdout = '',
    stderr = '';
  const child = spawn(program, args, {
    cwd: output,
    env: cleanEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  record.pid = child.pid;
  const timeout = setTimeout(() => {
    record.timedOut = true;
    process.kill(-child.pid, 'SIGTERM');
  }, 300000);
  child.stdout.on('data', bytes => (stdout += bytes));
  child.stderr.on('data', bytes => (stderr += bytes));
  child.stdin.on('error', () => undefined);
  child.stdin.end(stdin ?? '');
  const code = await new Promise((done, reject) => {
    child.once('error', reject);
    child.once('close', done);
  });
  clearTimeout(timeout);
  record.code = code;
  try {
    process.kill(-child.pid, 0);
    record.processGroupGone = false;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    record.processGroupGone = true;
  }
  assert.equal(
    record.processGroupGone,
    true,
    'Owned command group must exit before completion',
  );
  record.completedAt = new Date().toISOString();
  if (code !== 0) {
    await writeFile(
      join(output, `command-${commands.length}-failure.log`),
      redact(stdout + stderr),
      { mode: 0o600 },
    );
    throw new Error(`Owned command ${commands.length} failed: ${code}`);
  }
  return stdout + (program === 'docker' && args[0] === 'logs' ? stderr : '');
};
const install = (operation, stdin) =>
  command(
    'python3',
    [
      join(copiedArtifact, 'single_node_install.py'),
      operation,
      copiedArtifact,
      target,
      '--checksums-sha256',
      pin,
      ...(operation === 'init' ? ['--project', project] : []),
    ],
    stdin,
  );
const compose = args =>
  docker([
    'compose',
    '--env-file',
    '/dev/null',
    '-p',
    project,
    '-f',
    join(target, 'deployment.compose.json'),
    ...args,
  ]);
const docker = args => command('docker', args);
const waitFor = async (fn, description, milliseconds = 180000) => {
  const until = Date.now() + milliseconds;
  let last;
  while (Date.now() < until) {
    try {
      if (await fn()) return;
    } catch (error) {
      last = error.message;
    }
    await sleep(1000);
  }
  throw new Error(`${description}: ${redact(last ?? 'deadline exceeded')}`);
};
let apiUrl, baseURL;
const request = async (path, body, method = 'POST', expected = 200) => {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${path}: ${redact(text)}`);
  const parsed = JSON.parse(text);
  if (!['/me', '/team', '/team/enrollment-tokens'].includes(path))
    actions.push({
      method,
      path,
      status: response.status,
      body: parsed,
      at: new Date().toISOString(),
    });
  return parsed;
};
const serviceImages = Object.fromEntries(
  Object.entries(bundle.services).map(([service, reference]) => [
    service,
    bundle.images.find(item => item.references.includes(reference)).id,
  ]),
);
const inspectOwned = async () => {
  const ids = (
    await docker([
      'ps',
      '-aq',
      '--filter',
      `label=com.docker.compose.project=${project}`,
    ])
  )
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!ids.length) return [];
  const format =
    '{"Id":{{json .Id}},"Image":{{json .Image}},"Config":{"Labels":{{json .Config.Labels}}},"HostConfig":{"Memory":{{json .HostConfig.Memory}}},"NetworkSettings":{"Ports":{{json .NetworkSettings.Ports}}},"Mounts":{{json .Mounts}},"State":{"Status":{{json .State.Status}},"StartedAt":{{json .State.StartedAt}},"ExitCode":{{json .State.ExitCode}},"Health":{{with index .State "Health"}}{"Status":{{json .Status}}}{{else}}null{{end}}}}';
  const inspected = (await docker(['inspect', '--format', format, ...ids]))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  return inspected.map(info => {
    assert.equal(info.Config.Labels['com.docker.compose.project'], project);
    const service = info.Config.Labels['com.docker.compose.service'];
    assert.equal(info.Image, serviceImages[service]);
    assert.equal(info.HostConfig.Memory, 0);
    for (const bindings of Object.values(info.NetworkSettings.Ports ?? {}))
      for (const binding of bindings ?? [])
        assert.equal(binding.HostIp, '127.0.0.1');
    for (const mount of info.Mounts)
      if (mount.Type === 'bind') {
        assert.ok(
          mount.Source.startsWith(copiedArtifact + '/'),
          'Runtime public mount must be shipped artifact content',
        );
        assert.equal(mount.RW, false);
      }
    return {
      id: info.Id,
      service,
      image: info.Image,
      status: info.State.Status,
      startedAt: info.State.StartedAt,
      exitCode: info.State.ExitCode,
      health: info.State.Health?.Status,
      memoryLimit: info.HostConfig.Memory,
      mounts: info.Mounts.map(({ Type, Source, Destination, RW, Name }) => ({
        Type,
        Source,
        Destination,
        RW,
        Name,
      })),
      published: info.NetworkSettings.Ports,
    };
  });
};
const snapshot = async name => {
  let state;
  await waitFor(async () => {
    state = await inspectOwned();
    assert.deepEqual(
      state.map(item => item.service).sort(),
      Object.keys(serviceImages).sort(),
    );
    for (const item of state) {
      if (item.service === 'reference-mongo-init') {
        assert.equal(item.status, 'exited');
        assert.equal(item.exitCode, 0);
      } else {
        assert.equal(item.status, 'running');
        assert.equal(item.health, 'healthy');
      }
    }
    return true;
  }, 'Every packaged service healthy and initializer completed');
  await save(name, state);
  return state;
};
const search = async () => {
  const response = await fetch(`${apiUrl}/api/v2/search`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sourceId: source.id,
      startTime: new Date(Date.now() - 3 * 3600000).toISOString(),
      endTime: new Date(Date.now() + 3600000).toISOString(),
      where: `LogAttributes['proof.run']='${run}'`,
      whereLanguage: 'sql',
      select:
        "LogAttributes['proof.event_id'] AS event_id, Body AS body, toString(toUnixTimestamp64Nano(Timestamp)) AS event_ns, LogAttributes['clicksec.team_id'] AS trusted_team, LogAttributes['clicksec.event_id'] AS trusted_event, LogAttributes['clicksec.replay_command_id'] AS replay_command",
      maxResults: 2000,
    }),
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(response.status, 200);
  return response.json();
};
const accepted = async id => {
  const value = events.get(id);
  assert.ok(value);
  const attemptedAt = new Date().toISOString();
  const response = await fetch(`http://127.0.0.1:${ports.edge}/v1/logs`, {
    method: 'POST',
    headers: { authorization: team.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(value.payload),
    signal: AbortSignal.timeout(10000),
  });
  const attempt = producerAttempt(
    value,
    response.status,
    await response.text(),
    attemptedAt,
    new Date().toISOString(),
  );
  attempts.push(attempt);
  assert.equal(attempt.outcome, 'accepted');
  return attempt;
};
const producer = createIntegratedProducer({
  events,
  create: (id, time) => {
    assert.ok(!events.has(id));
    const value = producerEvent(run, id, time);
    events.set(id, value);
    return value;
  },
  accepted,
  search,
  waitFor,
});
const history = async id => {
  assert.match(id, /^[a-f0-9]{24}$/);
  const values = await Promise.all(
    ['', '/findings', '/executions'].map(suffix =>
      request(`/detections/${id}${suffix}`, undefined, 'GET'),
    ),
  );
  return {
    rule: values[0].data,
    findings: values[1].data,
    executions: values[2].data,
    receipts: [...receipts],
  };
};
const evaluate = async boundary => {
  if (boundary !== undefined)
    assert.equal(Math.floor(Date.now() / 60000) * 60000, boundary);
  const startedAt = new Date().toISOString();
  const app = (await inspectOwned()).find(item => item.service === 'app');
  const log = await docker([
    'exec',
    '-e',
    'RUN_SCHEDULED_TASKS_EXTERNALLY=true',
    app.id,
    'node',
    'packages/api/build/tasks/index.js',
    'check-alerts',
  ]);
  tasks.push({
    startedAt,
    completedAt: new Date().toISOString(),
    boundary,
    purpose:
      'Manual repeated-window idempotency only, after automatic delivery',
    command: ['node', 'packages/api/build/tasks/index.js', 'check-alerts'],
  });
  await writeFile(join(output, `alert-task-${tasks.length}.log`), redact(log), {
    mode: 0o600,
  });
};
const listen = (server, host = '127.0.0.1') =>
  new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => done(server.address().port));
  });
const close = server =>
  new Promise(done => {
    if (!server?.listening) return done();
    server.close(done);
    server.closeAllConnections();
  });

try {
  for (const kind of ['ps', 'volume', 'network']) {
    const args = kind === 'ps' ? ['ps', '-aq'] : [kind, 'ls', '-q'];
    assert.equal(
      (
        await docker([
          ...args,
          '--filter',
          `label=com.docker.compose.project=${project}`,
        ])
      ).trim(),
      '',
    );
  }
  await save('clean-target-before.json', {
    project,
    target,
    containers: [],
    volumes: [],
    networks: [],
    preexistingTarget: false,
  });
  installed = true;
  const initial = JSON.parse(await install('init'));
  ports = initial.ports;
  apiUrl = `http://127.0.0.1:${ports.api}`;
  baseURL = `http://127.0.0.1:${ports.app}`;
  await save('installer-init.json', initial);
  await waitFor(
    async () =>
      (
        await fetch(`${baseURL}/api/health`, {
          signal: AbortSignal.timeout(3000),
        })
      ).ok,
    'Normal artifact app startup',
  );
  assert.equal(
    (await request('/installation', undefined, 'GET')).isTeamExisting,
    false,
  );
  const registration = await fetch(`${apiUrl}/register/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `${run}@example.invalid`,
      password,
      confirmPassword: password,
    }),
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(registration.status, 200);
  cookie = registration.headers.get('set-cookie').split(';')[0];
  secrets.push(cookie, cookie.slice(cookie.indexOf('=') + 1));
  const owner = await request('/me', undefined, 'GET');
  team = await request('/team', undefined, 'GET');
  secrets.push(team.apiKey);
  const enrollment = {};
  for (const role of ['gateway', 'edge']) {
    const instanceUid = randomBytes(16).toString('hex');
    const value = await request(
      '/team/enrollment-tokens',
      { instanceUid, role, expiresInMinutes: 60 },
      'POST',
      201,
    );
    assert.equal(value.instanceUid, instanceUid);
    assert.equal(value.role, role);
    secrets.push(value.token);
    enrollment[role] = { instanceUid, token: value.token };
  }
  await install(
    'enroll',
    JSON.stringify({ teamApiKey: team.apiKey, ...enrollment }),
  );
  await waitFor(async () => {
    const rows = (await request('/agents', undefined, 'GET')).data;
    return (
      rows.length === 2 &&
      rows.every(
        row =>
          row.remoteConfigStatus?.status === 'APPLIED' &&
          row.reportedHash === row.offeredHash &&
          row.healthProof === 'current',
      )
    );
  }, 'Basic collector enrollment through normal installer');
  // Initial enrollment tokens are one-use. Preserve the same instance IDs and
  // rotate to the team credential through the shipped installer, before restart.
  await install(
    'enroll',
    JSON.stringify({
      teamApiKey: team.apiKey,
      gateway: { ...enrollment.gateway, token: team.apiKey },
      edge: { ...enrollment.edge, token: team.apiKey },
    }),
  );
  await save('enrollment.json', {
    roles: Object.keys(enrollment),
    instances: Object.fromEntries(
      Object.entries(enrollment).map(([role, value]) => [
        role,
        value.instanceUid,
      ]),
    ),
    credentialValuesPersistedInEvidence: false,
  });
  accessKey = owner.accessKey;
  assert.ok(accessKey);
  secrets.push(accessKey);
  connection = await request('/connections', {
    name: run,
    host: 'http://ch-server:8123',
    username: 'default',
    password: '',
  });
  source = await request('/sources', {
    name: run,
    kind: 'log',
    connection: connection.id,
    from: { databaseName: 'default', tableName: 'otel_logs' },
    timestampValueExpression: 'Timestamp',
    defaultTableSelectExpression: 'Timestamp,Body,ServiceName,LogAttributes',
    bodyExpression: 'Body',
    serviceNameExpression: 'ServiceName',
  });
  const ownerApp = (await inspectOwned()).find(item => item.service === 'app');
  const info = JSON.parse(
    await docker([
      'image',
      'inspect',
      '--format',
      '[{"Id":{{json .Id}},"Config":{"Labels":{{json .Config.Labels}}}}]',
      ownerApp.image,
    ]),
  )[0];
  assertAppSourceBinding(info, manifest, ownerApp.image);
  await save('image-provenance.json', {
    app: { id: info.Id, labels: info.Config.Labels },
    release: bundle.release,
    images: bundle.images,
  });
  await save('installation-resources.json', {
    project,
    run,
    baseURL,
    apiUrl,
    ownerId: owner.id,
    connectionId: connection.id,
    sourceId: source.id,
  });
  await snapshot('deployment-initial.json');
  const network = JSON.parse(
    await docker(['network', 'inspect', `${project}_internal`]),
  )[0];
  assert.equal(network.Labels['com.docker.compose.project'], project);
  const host = network.IPAM.Config[0].Gateway;
  receiver = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, `/${nonce}/notification`);
      let body = '';
      for await (const bytes of req) {
        body += bytes;
        assert.ok(body.length < 1024 * 1024);
      }
      assert.equal(typeof req.headers['idempotency-key'], 'string');
      JSON.parse(body);
      receipts.push({
        key: req.headers['idempotency-key'],
        body,
        receivedAt: new Date().toISOString(),
        acknowledgedStatus: 200,
      });
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end('{"accepted":true}');
    } catch {
      res.writeHead(500).end();
    }
  });
  const receiverPort = await listen(receiver, host);
  // Allowlisting the owned synthetic receiver is install configuration through
  // the normal shipped installer, not a product/global permission change.
  await install(
    'enroll',
    JSON.stringify({
      teamApiKey: team.apiKey,
      gateway: { ...enrollment.gateway, token: team.apiKey },
      edge: { ...enrollment.edge, token: team.apiKey },
      webhookHostnameAllowlist: host,
    }),
  );
  await waitFor(
    async () =>
      (
        await fetch(`${baseURL}/api/health`, {
          signal: AbortSignal.timeout(3000),
        })
      ).ok,
    'Owned receiver configuration',
  );
  const webhook = await request('/webhooks', {
    name: 'Owned security receiver',
    service: 'generic',
    url: `http://${host}:${receiverPort}/${nonce}/notification`,
    body: JSON.stringify({
      state: '{{state}}',
      startTime: '{{startTime}}',
      endTime: '{{endTime}}',
      eventId: '{{eventId}}',
      title: '{{title}}',
      body: '{{body}}',
    }),
  });
  const predicate = `LogAttributes['proof.run']='${run}' AND LogAttributes['proof.event_id'] LIKE 'ui-%' AND LogAttributes['proof.event_id'] != 'ui-filtered'`;
  const select = 'Timestamp, Body, ServiceName, SeverityText, LogAttributes';
  const saved = await request(
    '/saved-search',
    integratedSearchDefinition({ source: source.id, select, predicate }),
  );
  await producer.produce('ui-initial');
  await producer.produce('ui-filtered');
  const controls = [];
  for (const key of [undefined, 'invalid-synthetic-key']) {
    const response = await fetch(`http://127.0.0.1:${ports.ingest}/v1/logs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: key } : {}),
      },
      body: JSON.stringify(events.get('ui-initial').payload),
      signal: AbortSignal.timeout(10000),
    });
    const body = await response.text();
    controls.push({
      endpoint: '/v1/logs',
      receiver: 'authenticated-gateway',
      actor: key ? 'invalid-key' : 'anonymous',
      status: response.status,
      body,
    });
    await save('ingest-key-separation.json', controls);
    assert.ok(
      [401, 403].includes(response.status),
      `Gateway refusal returned ${response.status}: ${redact(body)}`,
    );
  }
  const keySession = await fetch(`${apiUrl}/me`, {
    headers: { authorization: team.apiKey },
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(keySession.status, 401);
  controls.push({
    endpoint: '/me',
    actor: 'ingest-key',
    status: keySession.status,
    body: await keySession.text(),
  });
  await save('ingest-key-separation.json', controls);
  const externalRefusal = await fetch(`${apiUrl}/api/v2/governance/usage`, {
    headers: { authorization: `Bearer ${accessKey}` },
    signal: AbortSignal.timeout(10000),
  });
  const externalBody = await externalRefusal.text();
  assert.equal(externalRefusal.status, 404);
  assert.deepEqual(JSON.parse(externalBody), {
    message: 'Unavailable in the single-node profile',
  });
  await save('external-profile-refusal.json', {
    endpoint: '/api/v2/governance/usage',
    actor: 'owned-access-key',
    status: externalRefusal.status,
    body: externalBody,
  });
  // All subsequent positive deliveries must come from the packaged cron.
  const definition = (name, interval = '1m', scheduleStartAt) => ({
    name,
    source: 'saved_search',
    savedSearchId: saved.id ?? saved._id,
    channel: { type: 'webhook', webhookId: webhook.data._id },
    interval,
    threshold: 2,
    thresholdType: 'above',
    ...(scheduleStartAt ? { scheduleStartAt } : {}),
    query: {
      sourceId: source.id,
      where: `LogAttributes['proof.run']='${run}' AND LogAttributes['proof.event_id'] LIKE 'ui-alert-%' AND LogAttributes['proof.event_id'] != 'ui-alert-end-boundary'`,
      whereLanguage: 'sql',
      filters: [],
    },
  });
  const disabled = (
    await request('/detections', definition('Disabled scheduler control'))
  ).data;
  const rule = (
    await request('/detections', definition('Automatic scheduler one minute'))
  ).data;
  // Refusal controls use real authenticated routes and preserve response bodies.
  const refusal = async (
    path,
    body,
    expected,
    cookieValue = cookie,
    headers = {},
  ) => {
    const response = await fetch(apiUrl + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookieValue ? { cookie: cookieValue } : {}),
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    actions.push({
      path,
      status: response.status,
      body: text,
      at: new Date().toISOString(),
    });
    assert.equal(response.status, expected, redact(text));
    return { path, status: response.status, body: text };
  };
  const gateControls = [];
  gateControls.push(
    await refusal('/clickhouse-proxy/', 'SELECT 1 FORMAT JSON', 200, cookie, {
      'content-type': 'text/plain',
      'x-hyperdx-connection-id': connection.id,
    }),
  );
  gateControls.push(
    await refusal(
      '/clickhouse-proxy/',
      'CREATE TABLE default.scheduler_forbidden (x UInt8) ENGINE=Memory',
      403,
      cookie,
      {
        'content-type': 'text/plain',
        'x-hyperdx-connection-id': connection.id,
      },
    ),
  );
  gateControls.push(
    await refusal(
      '/detections',
      { ...definition('Invalid interval'), interval: '1s' },
      400,
    ),
  );
  gateControls.push(
    await refusal('/detections/' + rule._id, undefined, 401, null),
  );
  // Public bootstrap registration is single-use; preserve its refusal.
  const email = `foreign-${run}@example.invalid`;
  const registrationRefusal = await fetch(`${apiUrl}/register/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, confirmPassword: password }),
    signal: AbortSignal.timeout(30000),
  });
  const refusedBody = await registrationRefusal.text();
  gateControls.push({
    path: '/register/password',
    status: registrationRefusal.status,
    body: refusedBody,
  });
  await save('read-tenant-profile-controls.json', gateControls);
  assert.equal(registrationRefusal.status, 409);
  // Match the existing disposable compiled-model viewer fixture. No session,
  // detection, event or alert execution is seeded. Actual login is required.
  const appForFixture = (await inspectOwned()).find(i => i.service === 'app');
  const seedScript = `const mongoose=require('mongoose');const Team=require('/app/packages/api/build/models/team.js').default;const User=require('/app/packages/api/build/models/user.js').default;let raw='';process.stdin.on('data',b=>raw+=b);process.stdin.on('end',async()=>{try{const input=JSON.parse(raw);await mongoose.connect('mongodb://db:27017/hyperdx?replicaSet=clicksec-reference-rs');const team=await Team.create({name:'Synthetic tenant boundary control'});const user=await User.register(new User({email:input.email,team:team._id,role:'viewer'}),input.password);console.log(JSON.stringify({teamId:team.id,userId:user.id}));}catch{process.stderr.write('Disposable tenant fixture failed');process.exitCode=1;}finally{await mongoose.disconnect();}});`;
  const foreignIdentity = JSON.parse(
    await command(
      'docker',
      ['exec', '-i', appForFixture.id, 'node', '-e', seedScript],
      JSON.stringify({ email, password }),
    ),
  );
  assert.notEqual(foreignIdentity.userId, owner.id);
  assert.notEqual(foreignIdentity.teamId, owner.team.id);
  await save('foreign-fixture-identity.json', {
    ...foreignIdentity,
    setup:
      'Existing disposable compiled-model viewer fixture; no seeded session, detections or events',
  });
  const other = await fetch(`${apiUrl}/login/password`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(other.status, 303);
  const foreignCookie = other.headers.get('set-cookie').split(';')[0];
  secrets.push(
    foreignCookie,
    foreignCookie.slice(foreignCookie.indexOf('=') + 1),
  );
  const foreignMe = await fetch(`${apiUrl}/me`, {
    headers: { cookie: foreignCookie },
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(foreignMe.status, 200);
  const loggedIn = await foreignMe.json();
  assert.equal(loggedIn.id, foreignIdentity.userId);
  assert.equal(loggedIn.team.id, foreignIdentity.teamId);
  for (const suffix of ['', '/findings', '/executions'])
    gateControls.push(
      await refusal(
        '/detections/' + rule._id + suffix,
        undefined,
        404,
        foreignCookie,
      ),
    );
  gateControls.push(
    await refusal('/clickhouse-proxy/', 'SELECT 1', 404, foreignCookie, {
      'content-type': 'text/plain',
      'x-hyperdx-connection-id': connection.id,
    }),
  );
  for (const [actor, actorCookie] of [
    ['owner', cookie],
    ['foreign', foreignCookie],
  ]) {
    for (const [path, method, body] of [
      ['/fleet-config', 'PUT', {}],
      ['/fleet-config/rollouts', 'POST', {}],
      ['/pipelines', 'POST', {}],
      ['/governance/usage', 'GET', undefined],
      ['/governance/storage-policy', 'GET', undefined],
      ['/cases', 'POST', {}],
      ['/detections', 'POST', { correlation: {} }],
      ['/alerts/preview', 'POST', { definition: { correlation: {} } }],
    ]) {
      const response = await fetch(apiUrl + path, {
        method,
        headers: { 'content-type': 'application/json', cookie: actorCookie },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10000),
      });
      const text = await response.text();
      const receipt = {
        actor,
        path,
        method,
        status: response.status,
        body: text,
      };
      gateControls.push(receipt);
      await save('read-tenant-profile-controls.json', gateControls);
      assert.equal(response.status, 404);
      assert.deepEqual(JSON.parse(text), {
        message: 'Unavailable in the single-node profile',
      });
    }
  }
  await save('read-tenant-profile-controls.json', gateControls);
  await waitFor(
    () =>
      Date.now() % 60000 < 12000 &&
      (Math.floor(Date.now() / 60000) + 1) % 5 !== 0,
    'Fresh real scheduler minute with a custom five-minute anchor',
    150000,
  );
  triggerBoundary = Math.floor(Date.now() / 60000) * 60000 + 60000;
  assert.notEqual(triggerBoundary % 300000, 0);
  const wideDefinition = definition(
    'Automatic custom five minute window',
    '5m',
    new Date(triggerBoundary - 300000).toISOString(),
  );
  // Restrict this rule to the first physical events so its later automatic
  // recovery remains independent of the one-minute post-restart retrigger.
  wideDefinition.query.where = `LogAttributes['proof.run']='${run}' AND LogAttributes['proof.event_id'] IN ('ui-alert-first','ui-alert-second','ui-alert-end-boundary')`;
  const wide = (await request('/detections', wideDefinition)).data;
  const beforeDisabled = await history(disabled._id);
  assert.equal(beforeDisabled.executions.length, 0);
  assert.equal(beforeDisabled.findings.length, 0);
  for (const id of ['ui-alert-first', 'ui-alert-second'])
    await producer.produce(id);
  // Synthetic event time at the exclusive edge; scheduling still uses the real
  // clock. This row must not leak into the first window's sample-log body.
  await producer.produce(
    'ui-alert-end-boundary',
    String(BigInt(triggerBoundary) * 1000000n),
  );
  assert.ok(
    Date.now() < triggerBoundary - 10000,
    'Events and rules must be ready before the actual cron tick',
  );
  for (const id of [rule._id, wide._id]) {
    const draft = (await history(id)).rule;
    await request(
      `/detections/${id}/enabled`,
      { enabled: true, expectedVersion: draft.version },
      'POST',
    );
  }
  const schedulerSnapshot = async name => {
    const installedConfig = JSON.parse(
      await readFile(join(target, 'deployment.compose.json')),
    );
    const flag =
      installedConfig.services.app.environment.RUN_SCHEDULED_TASKS_EXTERNALLY;
    assert.notEqual(flag, 'true');
    const app = (await inspectOwned()).find(i => i.service === 'app');
    const processes = await docker(['top', app.id, '-eo', 'pid,ppid,args']);
    assert.match(processes, /tasks\/index\.js check-alerts/);
    const executable = await docker([
      'exec',
      app.id,
      'node',
      '-e',
      "const fs=require('fs'),c=require('crypto');for(const p of ['packages/api/build/tasks/index.js','/etc/local/entry.sh','packages/api/build/config.js'])console.log(JSON.stringify({path:p,sha256:c.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}));console.log(JSON.stringify({externalScheduler:process.env.RUN_SCHEDULED_TASKS_EXTERNALLY??null}));",
    ]);
    const executables = executable
      .trim()
      .split('\n')
      .map(x => JSON.parse(x));
    assert.equal(executables.length, 4);
    assert.equal(executables[3].externalScheduler, null);
    assert.equal(
      executables.find(x => x.path === '/etc/local/entry.sh').sha256,
      manifest.entries.find(x => x.path === 'docker/hyperdx/entry.prod.sh')
        .sha256,
    );
    await save(name, {
      app,
      defaultFlag: flag ?? null,
      processes,
      executables,
    });
    return { ...app, executables };
  };
  const appBefore = await schedulerSnapshot('scheduler-before.json');
  const stored = async name => {
    const db = (await inspectOwned()).find(i => i.service === 'db');
    const ids = [rule._id, wide._id, disabled._id];
    const script = `const d=db.getSiblingDB('hyperdx');const ids=${JSON.stringify(ids)}.map(x=>ObjectId(x));const result={executions:d.detectionexecutions.find({alert:{$in:ids}},{token:0,snapshot:0,histories:0}).sort({_id:1}).toArray(),leases:d.detectionexecutionleases.find({alert:{$in:ids}},{token:0}).sort({_id:1}).toArray(),histories:d.alerthistories.find({alert:{$in:ids}},{findingSnapshot:0}).sort({_id:1}).toArray()};print(JSON.stringify(result));`;
    const value = JSON.parse(
      (
        await docker(['exec', db.id, 'mongosh', '--quiet', '--eval', script])
      ).trim(),
    );
    await save(name, value);
    return value;
  };
  const assertState = (snapshot, state, boundary, count) => {
    assert.equal(snapshot.rule.state, state);
    const execution = snapshot.executions.find(
      x => Date.parse(x.windowStart) === boundary,
    );
    assert.ok(execution);
    assert.equal(execution.status, 'completed');
    assert.deepEqual(execution.dateRange.map(Date.parse), [
      boundary - 60000,
      boundary,
    ]);
    const finding = snapshot.findings.find(
      x => x.executionId === execution._id && x.state === state,
    );
    assert.ok(finding);
    assert.ok(
      finding.lastValues.some(x => x.count === count || x.value === count),
    );
    assert.equal(execution.notifications.length, 1);
    assert.equal(execution.notifications[0].status, 'acknowledged');
    const matched = receipts.filter(
      r => r.key === execution.notifications[0].key,
    );
    assert.equal(matched.length, 1);
    const payload = JSON.parse(matched[0].body);
    assert.equal(payload.state, state);
    assert.equal(Number(payload.startTime), boundary - 60000);
    assert.equal(Number(payload.endTime), boundary);
    assertPayloadStatistic(payload, count);
    return execution;
  };
  await waitFor(
    async () => {
      const h = await history(rule._id);
      return (
        h.rule.state === 'ALERT' &&
        h.executions.some(
          x =>
            Date.parse(x.windowStart) === triggerBoundary &&
            x.status === 'completed',
        )
      );
    },
    'Automatic cron trigger',
    90000,
  );
  const trigger = await history(rule._id),
    wideTrigger = await history(wide._id);
  assertState(trigger, 'ALERT', triggerBoundary, 2);
  assert.equal(wideTrigger.rule.state, 'ALERT');
  assert.equal(wideTrigger.executions.length, 1);
  assert.equal(wideTrigger.executions[0].status, 'completed');
  assert.equal(
    Date.parse(wideTrigger.executions[0].windowStart),
    triggerBoundary,
  );
  assert.deepEqual(wideTrigger.executions[0].dateRange.map(Date.parse), [
    triggerBoundary - 300000,
    triggerBoundary,
  ]);
  const assertWide = (snapshot, boundary) => {
    const execution = snapshot.executions.find(
      x => x.status === 'completed' && Date.parse(x.windowStart) === boundary,
    );
    assert.ok(execution);
    const finding = snapshot.findings.find(
      x => x.executionId === execution._id,
    );
    assert.ok(finding);
    assert.equal(finding.analytics.backfilledBuckets, 0);
    assert.equal(execution.notifications.length, 1);
    const notification = execution.notifications[0];
    assert.equal(notification.status, 'acknowledged');
    const matched = receipts.filter(r => r.key === notification.key);
    assert.equal(matched.length, 1);
    const payload = JSON.parse(matched[0].body);
    assert.equal(payload.state, snapshot.rule.state);
    const sample = finding.lastValues.at(-1);
    const bucket = Date.parse(sample.startTime);
    const range = execution.dateRange.map(Date.parse);
    assert.equal(Number(payload.startTime), Math.max(bucket, range[0]));
    assert.equal(Number(payload.endTime), Math.min(bucket + 300000, range[1]));
    assertPayloadStatistic(payload, sample.count ?? sample.value);
    return {
      executionId: execution._id,
      key: notification.key,
      range,
      bucket,
      payload,
      statisticCount: sample.count ?? sample.value,
    };
  };
  const wideTriggerJoin = assertWide(wideTrigger, triggerBoundary);
  assert.ok(
    !wideTriggerJoin.payload.body.includes(`${run}:ui-alert-end-boundary`),
  );
  for (const id of ['ui-alert-first', 'ui-alert-second'])
    assert.ok(wideTriggerJoin.payload.body.includes(`${run}:${id}`));
  assert.equal(receipts.length, 2);
  assert.equal(new Set(receipts.map(r => r.key)).size, 2);
  await save('automatic-trigger.json', {
    boundary: triggerBoundary,
    rule: trigger,
    wide: wideTrigger,
    attempts,
  });
  const storedBefore = await stored('stored-trigger.json');
  // This one-shot invocation is a negative repeated-window control only.
  await evaluate(triggerBoundary);
  assert.deepEqual(await history(rule._id), trigger);
  assert.deepEqual(await history(wide._id), wideTrigger);
  assert.deepEqual(
    await stored('stored-after-manual-repeat.json'),
    storedBefore,
  );
  assert.ok(
    Date.now() < triggerBoundary + 35000,
    'Same-minute restart must start with enough time left',
  );
  await compose(['restart', 'app']);
  await waitFor(
    async () =>
      (
        await fetch(`${baseURL}/api/health`, {
          signal: AbortSignal.timeout(3000),
        })
      ).ok,
    'Real app restart',
    45000,
  );
  const appAfter = await schedulerSnapshot('scheduler-after-restart.json');
  assert.deepEqual(appAfter.executables, appBefore.executables);
  assert.equal(appAfter.id, appBefore.id);
  assert.equal(appAfter.image, appBefore.image);
  assert.notEqual(appAfter.startedAt, appBefore.startedAt);
  assert.equal(
    Math.floor(Date.now() / 60000) * 60000,
    triggerBoundary,
    'Restart readback must finish in the trigger minute',
  );
  assert.deepEqual(await history(rule._id), trigger);
  assert.deepEqual(await history(wide._id), wideTrigger);
  assert.deepEqual(
    await stored('stored-same-minute-restart.json'),
    storedBefore,
  );
  await save('same-minute-restart.json', {
    before: appBefore,
    after: appAfter,
    completedAt: new Date().toISOString(),
    boundary: triggerBoundary,
  });
  await waitFor(
    async () => {
      const h = await history(rule._id);
      return (
        h.rule.state === 'OK' &&
        h.executions.some(
          x =>
            Date.parse(x.windowStart) === triggerBoundary + 60000 &&
            x.status === 'completed',
        )
      );
    },
    'Automatic recovery after restart',
    90000,
  );
  const recovered = await history(rule._id);
  assertState(recovered, 'OK', triggerBoundary + 60000, 0);
  // The five-minute rule really received another cron opportunity in the SAME
  // scheduled window after process restart. Its execution must be unchanged.
  const wideRepeated = await history(wide._id);
  const withoutReceipts = h => ({ ...h, receipts: [] });
  assert.deepEqual(withoutReceipts(wideRepeated), withoutReceipts(wideTrigger));
  assert.equal(receipts.length, 3);
  assert.equal(
    receipts.filter(
      r => r.key === wideTrigger.executions[0].notifications[0].key,
    ).length,
    1,
  );
  const storedRecovery = await stored('stored-automatic-recovery.json');
  assert.deepEqual(
    storedRecovery.executions.filter(x => x.alert === wide._id),
    storedBefore.executions.filter(x => x.alert === wide._id),
  );
  await save('automatic-recovery-repeat.json', {
    rule: recovered,
    wide: wideRepeated,
    boundary: triggerBoundary + 60000,
  });
  const disabledAfter = await history(disabled._id);
  assert.equal(disabledAfter.rule.enabled, false);
  assert.deepEqual(disabledAfter.executions, []);
  assert.deepEqual(disabledAfter.findings, []);
  await save('disabled-rule-control.json', disabledAfter);
  // Fresh positive ingestion after restart must produce another automatic alert.
  for (const id of [
    'ui-alert-after-restart-first',
    'ui-alert-after-restart-second',
  ])
    await producer.produce(id);
  assert.ok(Date.now() < triggerBoundary + 110000);
  await waitFor(
    async () => {
      const h = await history(rule._id);
      return (
        h.rule.state === 'ALERT' &&
        h.executions.some(
          x =>
            Date.parse(x.windowStart) === triggerBoundary + 120000 &&
            x.status === 'completed',
        )
      );
    },
    'Fresh post-restart automatic trigger',
    90000,
  );
  const retriggered = await history(rule._id);
  assertState(retriggered, 'ALERT', triggerBoundary + 120000, 2);
  assert.equal(receipts.length, 4);
  await save('automatic-post-restart-trigger.json', retriggered);
  await request(
    `/detections/${rule._id}/enabled`,
    { enabled: false, expectedVersion: retriggered.rule.version },
    'POST',
  );
  await waitFor(
    async () => {
      const h = await history(wide._id);
      return (
        h.rule.state === 'OK' &&
        h.executions.some(
          x =>
            Date.parse(x.windowStart) === triggerBoundary + 300000 &&
            x.status === 'completed',
        )
      );
    },
    'Automatic custom five-minute recovery',
    240000,
  );
  const wideRecovered = await history(wide._id);
  assert.equal(wideRecovered.executions.length, 2);
  const wideRecoveryJoin = assertWide(wideRecovered, triggerBoundary + 300000);
  assert.equal(wideRecoveryJoin.statisticCount, 0);
  assert.equal(receipts.length, 5);
  await save('automatic-wide-recovery.json', wideRecovered);
  const wideStored = await stored('stored-wide-recovery.json');
  await evaluate(triggerBoundary + 300000);
  assert.deepEqual(await stored('stored-wide-manual-repeat.json'), wideStored);
  await waitFor(
    () => Date.now() >= triggerBoundary + 365000,
    'Next automatic five-minute repeat opportunity',
    90000,
  );
  assert.deepEqual(
    withoutReceipts(await history(wide._id)),
    withoutReceipts(wideRecovered),
  );
  assert.deepEqual(
    await stored('stored-wide-automatic-repeat.json'),
    wideStored,
  );
  assert.equal(receipts.length, 5);
  const rows = (await search()).data;
  assert.ok(rows.length < 2000);
  const accounting = reconcileProducer(rows, attempts);
  // Join each acknowledged body and bucket statistic to physical producer rows.
  const joins = [];
  for (const [snapshot, boundary] of [
    [trigger, triggerBoundary],
    [recovered, triggerBoundary + 60000],
    [retriggered, triggerBoundary + 120000],
    [wideTrigger, triggerBoundary],
    [wideRecovered, triggerBoundary + 300000],
  ]) {
    const execution = snapshot.executions.find(
      x => Date.parse(x.windowStart) === boundary && x.status === 'completed',
    );
    assert.ok(execution);
    const receipt = receipts.find(
      r => r.key === execution.notifications[0].key,
    );
    assert.ok(receipt);
    const payload = JSON.parse(receipt.body);
    const matching = rows.filter(row => {
      const t = Number(BigInt(row.event_ns) / 1000000n);
      const selected =
        snapshot.rule._id === wide._id
          ? [
              'ui-alert-first',
              'ui-alert-second',
              'ui-alert-end-boundary',
            ].includes(row.event_id)
          : row.event_id.startsWith('ui-alert-') &&
            row.event_id !== 'ui-alert-end-boundary';
      return (
        selected &&
        t >= Number(payload.startTime) &&
        t < Number(payload.endTime)
      );
    });
    const finding = snapshot.findings.find(
      x => x.executionId === execution._id,
    );
    assert.ok(finding);
    const bucketMs = snapshot.rule._id === wide._id ? 300000 : 60000;
    const range = execution.dateRange.map(Date.parse);
    const notifiedSample = finding.lastValues.find(sample =>
      Number(payload.startTime) === Math.max(Date.parse(sample.startTime), range[0]) &&
      Number(payload.endTime) === Math.min(Date.parse(sample.startTime) + bucketMs, range[1]),
    );
    assert.ok(notifiedSample, 'Notification must identify a stored statistic');
    const statisticCount = notifiedSample.count ?? notifiedSample.value;
    assert.equal(matching.length, statisticCount);
    assertPayloadStatistic(payload, statisticCount);
    for (const sample of finding.lastValues) {
      const bucket = Date.parse(sample.startTime);
      const selected = rows.filter(row => {
        const t = Number(BigInt(row.event_ns) / 1000000n);
        return (
          (snapshot.rule._id === wide._id
            ? [
                'ui-alert-first',
                'ui-alert-second',
                'ui-alert-end-boundary',
              ].includes(row.event_id)
            : row.event_id.startsWith('ui-alert-') &&
              row.event_id !== 'ui-alert-end-boundary') &&
          t >= Math.max(bucket, range[0]) &&
          t < Math.min(bucket + bucketMs, range[1])
        );
      });
      assert.equal(selected.length, sample.count ?? sample.value);
    }
    joins.push({
      executionId: execution._id,
      ruleId: snapshot.rule._id,
      range,
      receiptKey: receipt.key,
      bodySha256: digest(Buffer.from(receipt.body)),
      payload,
      statisticCount,
      payloadStatisticPresent: payload.state === 'ALERT',
      physicalEventIds: matching.map(r => r.event_id),
      finding,
    });
  }
  await save('window-row-payload-joins.json', {
    wideTriggerJoin,
    wideRecoveryJoin,
    joins,
  });

  await save('physical-rows.json', rows);
  await save('producer-attempts.json', attempts);
  await save('http-receipts.json', receipts);
  verifyCandidateSources(root, manifest);
  assert.equal(
    digest(await readFile(new URL(import.meta.url))),
    digest(runnerBytes),
    'Runner source changed during proof',
  );
  result = {
    status: 'passed',
    scope:
      'Normal packaged default scheduler, bounded real-clock fixture only; not catchup, transport exactly-once, disaster restore or full RC acceptance',
    project,
    run,
    head: manifest.head,
    sourceManifestSha256: digest(
      await readFile(join(root, '.clicksec-candidate-manifest.json')),
    ),
    checksumsSha256: pin,
    images: serviceImages,
    ruleId: rule._id,
    wideRuleId: wide._id,
    disabledRuleId: disabled._id,
    triggerBoundary,
    automaticReceipts: 5,
    customWindowPayloadAndPhysicalCountsJoined: true,
    customFiveMinuteAutomaticRecoveryAndRepeatedWindowNoOp: true,
    manualPositiveDeliveries: 0,
    accounting,
  };
  await save('scheduler-result.json', result);
} catch (error) {
  failure = error;
  await save('scheduler-failure.json', { error: redact(error.stack) });
} finally {
  const cleanupErrors = [];
  try {
    await close(receiver);
  } catch (error) {
    cleanupErrors.push(redact(error.stack));
  }
  if (installed) {
    try {
      for (const item of await inspectOwned()) {
        if (item.service === 'db') continue; // Mongo can log credential-bearing command documents.
        await writeFile(
          join(output, 'container-' + item.service + '.log'),
          redact(await docker(['logs', '--tail', '300', item.id])),
          { mode: 0o600 },
        );
      }
    } catch (error) {
      cleanupErrors.push(redact(error.stack));
    }
    try {
      await compose(['down', '--volumes', '--remove-orphans']);
    } catch (error) {
      cleanupErrors.push(redact(error.stack));
    }
  }
  const remaining = {};
  for (const kind of ['ps', 'volume', 'network']) {
    try {
      remaining[kind] = (
        await docker([
          ...(kind === 'ps' ? ['ps', '-aq'] : [kind, 'ls', '-q']),
          '--filter',
          `label=com.docker.compose.project=${project}`,
        ])
      ).trim();
      assert.equal(remaining[kind], '');
    } catch (error) {
      cleanupErrors.push(redact(error.stack));
    }
  }
  await save('cleanup-result.json', {
    errors: cleanupErrors,
    remaining,
    attemptedOwnedTeardown: installed,
    receiverClosed: !receiver?.listening,
  });
  await save('commands.json', commands);
  await save('api-receipts.json', actions);
  await save('manual-controls.json', tasks);
  await save('producer-attempts.json', attempts);
  await save('http-receipts.json', receipts);
  if (cleanupErrors.length && !failure)
    failure = new Error(cleanupErrors.join('\n'));
}
if (failure)
  throw new Error(redact(failure.stack ?? failure.message ?? String(failure)));
process.stdout.write(JSON.stringify(result) + '\n');
