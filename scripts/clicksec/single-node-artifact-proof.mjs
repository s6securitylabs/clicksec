#!/usr/bin/env node
// The target consumes only the shipped Python installer, image archive and
// public artifact assets. Candidate tooling observes the synthetic journey.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, cp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { digest } from './packaged-collector-runtime.mjs';
import { verifyCandidateSources } from '../ci/clicksec-isolated-candidate.mjs';
import {
  createIntegratedProducer,
  integratedSearchDefinition,
  verifyIntegratedJourney,
} from './integrated-release-accounting.mjs';
import {
  producerEvent,
  reconcileProducer,
} from './standard-collector-accounting.mjs';
import {
  producerAttempt,
  assertAppSourceBinding,
  createOperationOwner,
} from './packaged-installation-runtime.mjs';
import { mongoLogSummary } from './standard-collector-runtime.mjs';

const [candidateArg, artifactArg, checksumPin, evidenceArg] =
  process.argv.slice(2);
assert.ok(candidateArg && artifactArg && checksumPin && evidenceArg);
const root = resolve(candidateArg),
  artifact = resolve(artifactArg),
  output = resolve(evidenceArg);
await mkdir(output, { mode: 0o700 });
const manifest = JSON.parse(
  await readFile(join(root, '.clicksec-candidate-manifest.json')),
);
verifyCandidateSources(root, manifest);
const bundle = JSON.parse(await readFile(join(artifact, 'manifest.json')));
assert.equal(bundle.release.revision, manifest.head);
assert.equal(bundle.release.version, '0.1.0-rc.1');
assert.equal(bundle.profile, 'single-node');
assert.equal(digest(await readFile(join(artifact, 'SHA256SUMS'))), checksumPin);
const run = `standard-${randomBytes(8).toString('hex')}`;
const project = `clicksec-installation-${run.slice('standard-'.length)}`;
const copiedArtifact = join(output, 'artifact');
await cp(artifact, copiedArtifact, {
  recursive: true,
  errorOnExist: true,
  force: false,
});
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
const cleanEnv = {
  PATH: process.env.PATH,
  HOME: output,
  DOTENV_CONFIG_PATH: '/dev/null',
};
const execute = promisify(execFile);
const commands = [],
  attempts = [],
  events = new Map(),
  receipts = [],
  actions = [],
  tasks = [];
let receiver,
  controller,
  failure,
  installed = false,
  result,
  session,
  cookie,
  accessKey,
  source,
  connection,
  team,
  ports,
  triggerBoundary;
const controlOwner = createOperationOwner();
const sleep = ms => new Promise(done => setTimeout(done, ms));
const command = async (program, args, stdin) => {
  const record = { program, args, startedAt: new Date().toISOString() };
  commands.push(record);
  let stdout = '',
    stderr = '';
  const child = spawn(program, args, {
    cwd: output,
    env: cleanEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.on('data', bytes => (stdout += bytes));
  child.stderr.on('data', bytes => (stderr += bytes));
  child.stdin.on('error', () => undefined);
  child.stdin.end(stdin ?? '');
  const code = await new Promise((done, reject) => {
    child.once('error', reject);
    child.once('close', done);
  });
  record.code = code;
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
const install = (operation, stdin, args = []) =>
  command(
    'python3',
    [
      join(copiedArtifact, 'single_node_install.py'),
      operation,
      copiedArtifact,
      target,
      '--checksums-sha256',
      checksumPin,
      ...args,
    ],
    stdin,
  );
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
  return JSON.parse(text);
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
    app.id,
    'node',
    'packages/api/build/tasks/index.js',
    'check-alerts',
  ]);
  tasks.push({
    startedAt,
    completedAt: new Date().toISOString(),
    boundary,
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
  const initial = JSON.parse(
    await install('init', undefined, [
      '--project',
      project,
      '--external-scheduler',
    ]),
  );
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
  const initialEvent = await producer.produce('ui-initial'),
    filtered = await producer.produce('ui-filtered');
  session = {
    baseURL,
    cookie,
    run,
    sourceId: source.id,
    sourceName: source.name,
    savedSearchId: saved.id ?? saved._id,
    webhookId: webhook.data._id,
    predicate,
    select,
    initial: initialEvent,
    filtered,
    singleNodeArtifact: true,
  };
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
  controller = createServer((req, res) =>
    controlOwner
      .run(async () => {
        try {
          assert.ok(req.url.startsWith(`/${nonce}/`));
          const path = req.url.slice(nonce.length + 1);
          let raw = '';
          for await (const bytes of req) {
            raw += bytes;
            assert.ok(raw.length < 8192);
          }
          const body = raw ? JSON.parse(raw) : {};
          let value;
          if (req.method === 'GET' && path === '/session') value = session;
          else if (req.method === 'POST' && path === '/produce')
            value = await producer.produce(body.id);
          else if (req.method === 'POST' && path === '/prepare-event')
            value = producer.prepare(body.id);
          else if (req.method === 'POST' && path === '/deliver-event')
            value = await producer.deliver(body.id);
          else if (req.method === 'POST' && path === '/snapshot')
            value = await history(body.id);
          else if (req.method === 'POST' && path === '/evaluate') {
            await evaluate(body.expectedBoundary);
            value = await history(body.id);
          } else if (req.method === 'POST' && path === '/prepare-trigger') {
            await waitFor(
              () => Date.now() % 60000 < 10000,
              'Fresh scheduler minute',
              75000,
            );
            triggerBoundary = Math.floor(Date.now() / 60000) * 60000 + 60000;
            const values = [];
            for (const id of ['ui-alert-first', 'ui-alert-second'])
              values.push(
                await producer.produce(
                  id,
                  String(
                    BigInt(triggerBoundary - 59000) * 1000000n +
                      BigInt(values.length),
                  ),
                ),
              );
            value = {
              boundary: triggerBoundary,
              from: new Date(triggerBoundary - 60000).toISOString(),
              to: new Date(triggerBoundary).toISOString(),
              events: values,
            };
          } else if (req.method === 'POST' && path === '/await-trigger') {
            await waitFor(
              () => Date.now() >= triggerBoundary + 1000,
              'Trigger minute closes',
              75000,
            );
            assert.equal(
              Math.floor(Date.now() / 60000) * 60000,
              triggerBoundary,
            );
            value = { boundary: triggerBoundary };
          } else if (req.method === 'POST' && path === '/evaluate-next') {
            await waitFor(
              () => Date.now() >= triggerBoundary + 61000,
              'Adjacent recovery minute',
              75000,
            );
            await evaluate(triggerBoundary + 60000);
            value = await history(body.id);
          } else throw new Error('Unsupported owned proof command');
          actions.push({
            path,
            completedAt: new Date().toISOString(),
            ...(path === '/session' ? {} : { input: body, result: value }),
          });
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify(value));
        } catch (error) {
          actions.push({ path: redact(req.url), error: redact(error.stack) });
          res
            .writeHead(500)
            .end(JSON.stringify({ error: redact(error.message) }));
        }
      })
      .catch(() => {
        if (!res.headersSent) res.writeHead(503).end();
      }),
  );
  const controlPort = await listen(controller);
  const browser = await execute(
    process.execPath,
    [
      join(root, 'node_modules/@playwright/test/cli.js'),
      'test',
      '--config',
      join(root, 'packages/app/playwright.release.config.ts'),
      '--timeout',
      '900000',
    ],
    {
      cwd: root,
      env: {
        ...cleanEnv,
        NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
        CLICKSEC_RELEASE_CONTROL_URL: `http://127.0.0.1:${controlPort}/${nonce}`,
        CLICKSEC_RELEASE_BROWSER_OUTPUT: join(output, 'browser'),
        CLICKSEC_RELEASE_SINGLE_NODE_ARTIFACT: '1',
      },
      timeout: 2100000,
      maxBuffer: 8 * 1024 * 1024,
    },
  ).catch(async error => {
    await writeFile(
      join(output, 'browser-run.log'),
      redact((error.stdout ?? '') + (error.stderr ?? '')),
      { mode: 0o600 },
    );
    throw error;
  });
  await writeFile(
    join(output, 'browser-run.log'),
    redact(browser.stdout + browser.stderr),
    { mode: 0o600 },
  );
  const browserEvidence = JSON.parse(
    await readFile(join(output, 'browser/integrated-journey.json')),
  );
  assert.equal(browserEvidence.status, 'passed');
  assert.equal(browserEvidence.alertRestartRetained, true);
  assert.equal(browserEvidence.profileIsolation.length, 16);
  assert.equal(browserEvidence.retention.status, 'HELD');
  const rows = (await search()).data;
  assert.ok(rows.length < 2000);
  const journey = {
    status: 'passed',
    sourceId: source.id,
    dashboardId: browserEvidence.dashboardId,
    detectionId: browserEvidence.detectionId,
    browser: browserEvidence,
  };
  const accounting = reconcileProducer(rows, attempts);
  const integratedAccounting = verifyIntegratedJourney({
    journey,
    attempts,
    rows,
    receipts,
  });
  await save('physical-rows.json', rows);
  await snapshot('deployment-final.json');
  const ids = (await inspectOwned())
    .filter(item => item.status === 'running')
    .map(item => item.id);
  const stats = await docker([
    'stats',
    '--no-stream',
    '--format',
    '{{json .}}',
    ...ids,
  ]);
  await save('resource-observation.json', {
    host: JSON.parse(
      await docker([
        'info',
        '--format',
        '{"cpus":{{.NCPU}},"memoryBytes":{{.MemTotal}},"architecture":"{{.Architecture}}"}',
      ]),
    ),
    dockerStats: stats
      .trim()
      .split('\n')
      .map(row => JSON.parse(row)),
    memoryLimits: 0,
    queueMaxSizeMiB: 64,
    processorLimitMiB: 1500,
    processorSpikeMiB: 512,
    measurement:
      'one local synthetic end-of-journey sample; not a peak, throughput, full memory cap or production sizing result',
  });
  verifyCandidateSources(root, manifest);
  result = {
    status: 'passed',
    project,
    run,
    head: manifest.head,
    sourceManifestSHA256: digest(
      await readFile(join(root, '.clicksec-candidate-manifest.json')),
    ),
    artifactChecksumPin: checksumPin,
    images: serviceImages,
    accounting,
    integratedAccounting,
    browserEvidenceSHA256: digest(
      await readFile(join(output, 'browser/integrated-journey.json')),
    ),
    scope: 'M4 artifact and clean install core journey only',
    milestone2: 'OPEN',
    milestone3: 'OPEN',
    rc: 'INCOMPLETE',
  };
} catch (error) {
  failure = error;
  await save('failure.json', { error: redact(error.stack) });
} finally {
  await close(controller);
  await controlOwner.drain();
  await close(receiver);
  if (installed) {
    try {
      const owned = await inspectOwned();
      const anonymousVolumes = [
        ...new Set(
          owned.flatMap(item =>
            item.mounts
              .filter(
                mount =>
                  mount.Type === 'volume' && /^[0-9a-f]{64}$/.test(mount.Name),
              )
              .map(mount => mount.Name),
          ),
        ),
      ];
      await save('owned-anonymous-volume-identities.json', {
        project,
        mounts: owned.flatMap(item =>
          item.mounts
            .filter(mount => anonymousVolumes.includes(mount.Name))
            .map(mount => ({
              containerId: item.id,
              service: item.service,
              name: mount.Name,
              destination: mount.Destination,
            })),
        ),
      });
      for (const item of owned) {
        const log = await docker(['logs', item.id]);
        if (item.service === 'db')
          await save('mongo-log-summary.json', mongoLogSummary(log));
        else
          await writeFile(
            join(output, `${item.service}-runtime.log`),
            redact(log),
            { mode: 0o600 },
          );
      }
      await install('down');
      // Normal operator down retains state. This disposable clean-install proof
      // separately removes only volumes owned by its exact synthetic project.
      const volumes = (
        await docker([
          'volume',
          'ls',
          '-q',
          '--filter',
          `label=com.docker.compose.project=${project}`,
        ])
      )
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (volumes.length) {
        const identities = JSON.parse(
          await docker(['volume', 'inspect', ...volumes]),
        );
        for (const volume of identities)
          assert.equal(volume.Labels['com.docker.compose.project'], project);
        await save(
          'owned-volume-disposal.json',
          identities.map(({ Name, Labels }) => ({
            name: Name,
            project: Labels['com.docker.compose.project'],
          })),
        );
        await docker(['volume', 'rm', ...volumes]);
      }
      if (anonymousVolumes.length) {
        for (const name of anonymousVolumes)
          assert.equal(
            (await docker(['ps', '-aq', '--filter', `volume=${name}`])).trim(),
            '',
          );
        const identities = JSON.parse(
          await docker(['volume', 'inspect', ...anonymousVolumes]),
        );
        for (const volume of identities) {
          assert.ok(anonymousVolumes.includes(volume.Name));
          assert.ok(
            Object.hasOwn(volume.Labels ?? {}, 'com.docker.volume.anonymous'),
          );
        }
        await docker(['volume', 'rm', ...anonymousVolumes]);
        for (const name of anonymousVolumes)
          assert.equal(
            (
              await docker(['volume', 'ls', '-q', '--filter', `name=${name}`])
            ).trim(),
            '',
          );
        await save('owned-anonymous-volume-disposal.json', {
          project,
          names: anonymousVolumes,
          status: 'passed',
        });
      }
      for (const args of [
        ['ps', '-aq'],
        ['volume', 'ls', '-q'],
        ['network', 'ls', '-q'],
      ])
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
      await save('cleanup.json', {
        status: 'passed',
        project,
        remainingContainers: [],
        remainingVolumes: [],
        remainingNetworks: [],
        imagesPreserved: true,
      });
    } catch (error) {
      failure ??= error;
      await save('cleanup-failure.json', { error: redact(error.stack) });
    }
  }
  await save('commands.json', commands);
  await save('producer-transcript.json', attempts);
  await save('control-actions.json', actions);
  await save('alert-tasks.json', tasks);
  await save('local-receipts.json', receipts);
}
if (failure) {
  process.stderr.write(`${redact(failure.stack)}\n`);
  process.exitCode = 1;
} else {
  await save('result.json', result);
  process.stdout.write(
    JSON.stringify({ status: 'passed', project, output, head: manifest.head }) +
      '\n',
  );
}
