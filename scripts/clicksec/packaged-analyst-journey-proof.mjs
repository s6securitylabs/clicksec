#!/usr/bin/env node
// Supported reference package only, in a fresh uniquely owned loopback deployment.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { port } from './managed-team-proof-runtime.mjs';
import { digest, sourceIdentity } from './packaged-collector-runtime.mjs';
import { verifyCandidateSources } from '../ci/clicksec-isolated-candidate.mjs';
import {
  producerEvent,
  reconcileProducer,
} from './standard-collector-accounting.mjs';
import {
  createIntegratedProducer,
  integratedSearchDefinition,
  verifyIntegratedJourney,
} from './integrated-release-accounting.mjs';
import { executeReferenceRollout } from './reference-image-rollout.mjs';
import { artifactHashes } from './release-candidate-artifacts.mjs';
import {
  assertFreshAppliedAgent,
  mongoLogSummary,
} from './standard-collector-runtime.mjs';
import {
  isolatedActuation,
  browserBuildInvocation,
  referenceRolloutResponseStatus,
  producerAttempt,
  createOperationOwner,
  runCleanupSteps,
  deploymentSnapshot,
  assertRecoveryTransition,
  assertRetainedAgents,
  assertAppSourceBinding,
  assertLocalDigestStore,
  REFERENCE_WEBHOOK_NAME,
  DEFAULT_SERVICES,
  RECOVERY_STAGES,
} from './packaged-installation-runtime.mjs';

const execute = promisify(execFile);
assert.equal(process.env.CLICKSEC_PACKAGED_INSTALLATION_ISOLATED, '1');
const queryAccountingOnly =
  process.env.CLICKSEC_RELEASE_QUERY_ACCOUNTING === '1';
const root = resolve(process.env.CLICKSEC_INSTALLATION_CANDIDATE_ROOT ?? '');
const evidenceRoot = resolve(
  process.env.CLICKSEC_INSTALLATION_EVIDENCE_ROOT ?? '',
);
assert.ok(process.env.CLICKSEC_INSTALLATION_CANDIDATE_ROOT);
assert.ok(process.env.CLICKSEC_INSTALLATION_EVIDENCE_ROOT);
const manifest = JSON.parse(
  await readFile(join(root, '.clicksec-candidate-manifest.json'), 'utf8'),
);
verifyCandidateSources(root, manifest);
const run = `standard-${randomBytes(8).toString('hex')}`;
const project = `clicksec-installation-${run.slice('standard-'.length)}`;
const output = join(evidenceRoot, project);
await mkdir(output, { mode: 0o700 });
const overlay = join(output, 'deployment.compose.json');
const composeEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  HYPERDX_API_PORT: '8000',
  HYPERDX_APP_PORT: '8080',
  HYPERDX_OPAMP_PORT: '4320',
  HYPERDX_APP_URL: 'http://127.0.0.1',
  HYPERDX_API_KEY: '',
  HYPERDX_LOG_LEVEL: 'info',
  CLICKSEC_COLLECTOR_BATCH_TIMEOUT: '100ms',
  HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE: 'default',
  HDX_IMAGE_REPO: 'unused',
  CH_IMAGE_REPO: 'unused',
  IMAGE_NAME_DOCKERHUB: 'unused',
  NEXT_OTEL_COLLECTOR_IMAGE_NAME_DOCKERHUB: 'unused',
  IMAGE_VERSION: 'unused',
  CLICKSEC_INGEST_HOST_IP: '127.0.0.1',
  USAGE_STATS_ENABLED: 'false',
};
const secrets = [
  randomBytes(32).toString('hex'),
  `LocalProof#Aa1${randomBytes(16).toString('hex')}`,
  randomBytes(32).toString('hex'),
  randomBytes(32).toString('hex'),
  randomBytes(32).toString('hex'),
];
const [sessionSecret, password, nonce, clickhousePassword, storageSecret] =
  secrets;
Object.assign(composeEnv, {
  CLICKSEC_CLICKHOUSE_PASSWORD: clickhousePassword,
  RUSTFS_ACCESS_KEY: 'installation-proof',
  RUSTFS_SECRET_KEY: storageSecret,
});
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
const saveText = (name, value) =>
  writeFile(join(output, name), redact(value), { mode: 0o600 });
const commands = [],
  stages = [],
  attempts = [],
  events = new Map(),
  receipts = [],
  actions = [],
  tasks = [];
let receiver,
  controller,
  failure,
  result,
  cookie,
  accessKey,
  team,
  source,
  connection,
  initialAgents;
const controllerOwner = createOperationOwner();
let paused = false,
  created = false,
  triggerBoundary;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const docker = async (
  args,
  env = composeEnv,
  input,
  summarizeMongoLogs = false,
) => {
  const record = {
    args: args[0] === 'build' ? args : args.map(value => redact(value)),
    startedAt: new Date().toISOString(),
  };
  commands.push(record);
  try {
    // execFile has no stdin option; build version layers through a private Dockerfile instead.
    assert.equal(input, undefined);
    const value = await execute('docker', args, {
      cwd: root,
      env,
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    record.code = 0;
    record.completedAt = new Date().toISOString();
    return value.stdout;
  } catch (error) {
    record.code = error.code;
    record.completedAt = new Date().toISOString();
    const diagnostic = (error.stdout ?? '') + (error.stderr ?? '');
    if (summarizeMongoLogs) {
      await save(
        `command-failure-${commands.length}-mongo-summary.json`,
        mongoLogSummary(diagnostic),
      );
    } else {
      await saveText(`command-failure-${commands.length}.log`, diagnostic);
    }
    throw new Error(
      `Docker command ${commands.length} failed: ${summarizeMongoLogs ? error.code : redact(error.message)}`,
    );
  }
};
const dcPrefix = [
  'compose',
  '--env-file',
  '/dev/null',
  '-f',
  join(root, 'docker-compose.yml'),
  '-f',
  join(root, 'docker-compose.reference.yml'),
  '-f',
  overlay,
  '-p',
  project,
];
const dc = (...args) => docker([...dcPrefix, ...args]);
const waitFor = async (predicate, message, timeout = 180_000) => {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (error) {
      last = redact(error.message);
    }
    await sleep(1000);
  }
  throw new Error(`${message}: ${last ?? 'deadline exceeded'}`);
};
const request = async (path, body, method = 'POST', status = 200) => {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${redact(text)}`);
  return JSON.parse(text);
};
const close = server =>
  new Promise(done => {
    if (!server?.listening) return done();
    server.close(done);
    server.closeAllConnections();
  });
const listen = (server, host = '127.0.0.1') =>
  new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => done(server.address().port));
  });
const ports = Object.fromEntries(
  await Promise.all(
    [
      'api',
      'app',
      'ingest',
      'health',
      'metrics',
      'edge',
      'syslog',
      'ch',
      's3',
      'grpc',
      'fluent',
    ].map(async name => [name, await port()]),
  ),
);
assert.equal(new Set(Object.values(ports)).size, Object.keys(ports).length);
const apiUrl = `http://127.0.0.1:${ports.api}`;
const baseURL = `http://127.0.0.1:${ports.app}`;
const appImage = process.env.CLICKSEC_INSTALLATION_APP_IMAGE;
const packageImage = process.env.CLICKSEC_INSTALLATION_COLLECTOR_IMAGE;
for (const image of [appImage, packageImage])
  assert.match(image ?? '', /^sha256:[a-f0-9]{64}$/u);
const imageInfo = image =>
  docker(['image', 'inspect', image]).then(value => JSON.parse(value)[0]);
const imageVersions = {};
const repository = `clicksec-installation-${run.slice('standard-'.length)}/collector`;
// JSON cannot spell Compose !override; the private YAML below explicitly replaces all publishes.
const definition = { app: {}, gateway: {}, edge: {} };
const publicBinds = [
  ['docker/clickhouse/local/config.xml', '/etc/clickhouse-server/config.xml'],
  ['docker/clickhouse/local/users.xml', '/etc/clickhouse-server/users.xml'],
  [
    'docker/otel-collector/edge.config.yaml',
    '/etc/otelcol-contrib/edge.config.yaml',
  ],
  [
    'scripts/init-reference-mongo-replica-set.sh',
    '/opt/clicksec/init-reference-mongo-replica-set.sh',
  ],
].map(([sourcePath, target], index) => ({
  sourcePath,
  target,
  copy: join(output, `public-bind-${index}`),
}));
const verifyPublicBinds = async () => {
  for (const binding of publicBinds) {
    const entry = manifest.entries.find(
      value => value.path === binding.sourcePath,
    );
    assert.equal(digest(await readFile(binding.copy)), entry.sha256);
  }
};
const writeOverlay = async () => {
  const quoted = value => JSON.stringify(value);
  const envLines = values =>
    Object.entries(values)
      .map(([key, value]) => `      ${key}: ${quoted(String(value))}`)
      .join('\n');
  const publish = values =>
    '    ports: !override\n' +
    values.map(value => `      - ${quoted(value)}`).join('\n');
  const text = `services:\n  app:\n    image: ${quoted(appImage)}\n    pull_policy: never\n${publish([`127.0.0.1:${ports.api}:8000`, `127.0.0.1:${ports.app}:8080`])}\n    environment:\n${envLines({ FRONTEND_URL: baseURL, HYPERDX_APP_URL: 'http://127.0.0.1', USAGE_STATS_ENABLED: 'false', EXPRESS_SESSION_SECRET: sessionSecret, RUN_SCHEDULED_TASKS_EXTERNALLY: 'true', WEBHOOK_HOSTNAME_ALLOWLIST: definition.app.webhookHost ?? '127.0.0.1', ...definition.app })}\n  otel-collector:\n    image: \${CLICKSEC_REFERENCE_GATEWAY_IMAGE:-${imageVersions.prior?.reference ?? packageImage}}\n    pull_policy: never\n${publish([`127.0.0.1:${ports.ingest}:4318`, `127.0.0.1:${ports.health}:13133`, `127.0.0.1:${ports.metrics}:8888`, `127.0.0.1:${ports.grpc}:4317`, `127.0.0.1:${ports.fluent}:24225`])}\n    environment:\n${envLines(definition.gateway)}\n  otel-collector-edge:\n    image: \${CLICKSEC_REFERENCE_EDGE_IMAGE:-${imageVersions.prior?.reference ?? packageImage}}\n    pull_policy: never\n${publish([`127.0.0.1:${ports.edge}:4319`, `127.0.0.1:${ports.syslog}:5514`])}\n    environment:\n${envLines(definition.edge)}\n    volumes:\n      - ${quoted(`${publicBinds[2].copy}:${publicBinds[2].target}:ro`)}\n  ch-server:\n    image: ${quoted(process.env.CLICKSEC_INSTALLATION_CH_IMAGE)}\n    volumes:\n      - ${quoted(`${publicBinds[0].copy}:${publicBinds[0].target}:ro`)}\n      - ${quoted(`${publicBinds[1].copy}:${publicBinds[1].target}:ro`)}\n${publish([`127.0.0.1:${ports.ch}:9000`])}\n  db:\n    image: ${quoted(process.env.CLICKSEC_INSTALLATION_MONGO_IMAGE)}\n  reference-mongo-init:\n    image: ${quoted(process.env.CLICKSEC_INSTALLATION_MONGO_IMAGE)}\n    volumes:\n      - ${quoted(`${publicBinds[3].copy}:${publicBinds[3].target}:ro`)}\n  rustfs:\n    image: ${quoted(process.env.CLICKSEC_INSTALLATION_RUSTFS_IMAGE)}\n${publish([`127.0.0.1:${ports.s3}:9000`])}\n    environment:\n      RUSTFS_ACCESS_KEY: local-${run}\n      RUSTFS_SECRET_KEY: ${quoted(password)}\n`;
  await writeFile(overlay, text, { mode: 0o600 });
};
const infos = async () => {
  const ids = (await dc('ps', '-q')).trim().split(/\s+/u).filter(Boolean);
  return ids.length ? JSON.parse(await docker(['inspect', ...ids])) : [];
};
const snapshot = async name => {
  let state;
  await waitFor(async () => {
    state = deploymentSnapshot(await infos(), project);
    return true;
  }, 'All default packaged services running and healthy');
  await save(name, state);
  return state;
};
const agentRows = async () => {
  const rows = await request('/agents', undefined, 'GET');
  assert.ok(Array.isArray(rows.data));
  return rows.data;
};
const applied = async (before, deployment) => {
  let rows;
  await waitFor(async () => {
    rows = await agentRows();
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.remoteConfigStatus?.status, 'APPLIED');
      assert.ok(row.offeredHash);
      assert.equal(row.reportedHash, row.offeredHash);
      assert.equal(row.healthProof, 'current');
      if (deployment) {
        const service =
          row.role === 'gateway' ? 'otel-collector' : 'otel-collector-edge';
        assertFreshAppliedAgent(
          { data: rows },
          row.instanceUid,
          deployment[service],
          row.role,
        );
      }
    }
    if (before) assertRetainedAgents(before, rows);
    return (
      await fetch(`http://127.0.0.1:${ports.health}/`, {
        signal: AbortSignal.timeout(3000),
      })
    ).ok;
  }, 'Both real enrolled supervisors apply and advance');
  return rows;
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
      startTime: new Date(Date.now() - 3 * 3600_000).toISOString(),
      endTime: new Date(Date.now() + 3600_000).toISOString(),
      where: `LogAttributes['proof.run']='${run}'`,
      whereLanguage: 'sql',
      select:
        "LogAttributes['proof.event_id'] AS event_id, Body AS body, toString(toUnixTimestamp64Nano(Timestamp)) AS event_ns, LogAttributes['clicksec.team_id'] AS trusted_team, LogAttributes['clicksec.event_id'] AS trusted_event, LogAttributes['clicksec.replay_command_id'] AS replay_command",
      maxResults: 2000,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  return response.json();
};
const createEvent = (id, timestamp) => {
  assert.ok(!events.has(id));
  const value = producerEvent(run, id, timestamp);
  events.set(id, value);
  return value;
};
const accepted = async id => {
  const value = events.get(id);
  assert.ok(value);
  const attemptedAt = new Date().toISOString();
  const response = await fetch(`http://127.0.0.1:${ports.edge}/v1/logs`, {
    method: 'POST',
    headers: { authorization: team.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(value.payload),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  const attempt = producerAttempt(
    value,
    response.status,
    text,
    attemptedAt,
    new Date().toISOString(),
  );
  attempts.push(attempt);
  assert.equal(attempt.outcome, 'accepted');
  return attempt;
};
const producer = createIntegratedProducer({
  events,
  create: createEvent,
  accepted,
  search,
  waitFor,
});
const history = async id => {
  assert.match(id, /^[a-f0-9]{24}$/u);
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
    assert.equal(Math.floor(Date.now() / 60_000) * 60_000, boundary);
  const startedAt = new Date().toISOString();
  const log = await dc(
    'exec',
    '-T',
    'app',
    'node',
    'packages/api/build/tasks/index.js',
    'check-alerts',
  );
  tasks.push({
    startedAt,
    completedAt: new Date().toISOString(),
    boundary,
    command: ['node', 'packages/api/build/tasks/index.js', 'check-alerts'],
    runtime: 'NODE_ENV=production inside packaged app',
  });
  await saveText(`alert-task-${tasks.length}.log`, log);
};
const rollout = async (command, fleetVersion) => {
  let actual;
  await executeReferenceRollout(
    {
      command,
      apply: true,
      fleetVersion,
      selector: {
        role: 'edge',
        labels: { 'compose-service': 'otel-collector-edge' },
      },
    },
    {
      request: (method, path, body) =>
        request(
          path,
          body,
          method,
          referenceRolloutResponseStatus(method, path),
        ),
      allowedRepositories: new Set([repository]),
      actuate: plan =>
        isolatedActuation(plan, {
          root,
          project,
          overlay,
          env: composeEnv,
          docker,
        }),
      sleep,
      output: value => {
        actual = value;
      },
    },
  );
  assert.equal(actual.converged, true);
  return actual;
};
const recover = async stage => {
  assert.equal(stage, RECOVERY_STAGES[stages.length]);
  const before = await snapshot(`${stage}-before.json`);
  const agentsBefore = await applied();
  await verifyPublicBinds();
  const retainedConfig = digest(await readFile(overlay));
  let event, actuation;
  if (stage === 'restart' || stage === 'recreate') {
    // Genuine ACK while storage cannot write, before killing the owning supervisors.
    await dc('pause', 'ch-server');
    paused = true;
    event = producer.prepare(`ui-recovery-${stage}`);
    const attempt = await accepted(event.id);
    assert.equal(attempt.outcome, 'accepted');
    // Flush the reference's real 100ms batch to persistent sending queues before hard kill.
    await sleep(2000);
    await dc('kill', '-s', 'SIGKILL', 'otel-collector-edge', 'otel-collector');
    await dc('unpause', 'ch-server');
    paused = false;
    await dc('stop', ...DEFAULT_SERVICES);
    await dc(
      'up',
      '-d',
      '--no-build',
      '--pull',
      'never',
      ...(stage === 'recreate' ? ['--force-recreate'] : []),
      ...DEFAULT_SERVICES,
    );
    // The held event has already been sent once. Do not retry it to manufacture retention.
    await waitFor(
      async () =>
        (await search()).data.some(
          row =>
            row.event_id === event.id &&
            row.body === event.body &&
            row.event_ns === event.timestamp,
        ),
      'Acknowledged queued event survives stack recovery',
    );
    event = { ...event, deliveredAt: attempt.attemptedAt };
  } else if (stage === 'upgrade') {
    const fleet = await request('/fleet-config', undefined, 'GET');
    await request(
      '/fleet-config',
      {
        expectedVersion: fleet.version,
        content: {
          image: {
            repository,
            digest: imageVersions.candidate.digest,
            expectedServiceVersion: '0.167.0',
          },
          service: { telemetry: { logs: { level: 'debug' } } },
        },
        reason: 'Isolated packaged image upgrade',
      },
      'PUT',
    );
    actuation = await rollout('rollout', fleet.version + 1);
    assert.equal(actuation.completed, false);
    assert.equal(actuation.canaryActive, true);
    composeEnv.CLICKSEC_REFERENCE_EDGE_IMAGE =
      imageVersions.candidate.reference;
    event = await producer.produce('ui-recovery-upgrade');
  } else {
    actuation = await rollout('rollback', result.baselineFleetVersion);
    assert.equal(actuation.completed, true);
    assert.equal(actuation.canaryActive, false);
    composeEnv.CLICKSEC_REFERENCE_EDGE_IMAGE = imageVersions.prior.reference;
    event = await producer.produce('ui-recovery-rollback');
  }
  const after = await snapshot(`${stage}-after.json`);
  const agentsAfter = await applied(agentsBefore, after);
  assert.deepEqual(
    deploymentSnapshot(await infos(), project),
    after,
    'Recovered generations must not change during readiness',
  );
  await verifyPublicBinds();
  assertRecoveryTransition(before, after, stage);
  assert.equal(
    digest(await readFile(overlay)),
    retainedConfig,
    'Private deployment configuration remains unchanged',
  );
  const record = {
    stage,
    before,
    after,
    agentsBefore,
    agentsAfter,
    event,
    actuation,
    configurationSha256: retainedConfig,
  };
  stages.push(record);
  await save(`recovery-${stage}.json`, record);
  return event;
};
try {
  assertLocalDigestStore(
    JSON.parse(await docker(['info', '--format', '{{json .DriverStatus}}'])),
  );
  // Browser page objects import workspace runtime modules on the host. Build
  // their normal frozen common package; the Docker image's dist is not shared.
  const build = browserBuildInvocation(root, output, process.env.PATH);
  const buildStartedAt = new Date().toISOString();
  const common = await execute(build.command, build.args, build.options).catch(
    async error => {
      await saveText(
        'browser-common-build.log',
        (error.stdout ?? '') + (error.stderr ?? ''),
      );
      throw error;
    },
  );
  await saveText('browser-common-build.log', common.stdout + common.stderr);
  verifyCandidateSources(root, manifest);
  const browserArtifacts = await artifactHashes(root, [
    'packages/common-utils/dist',
  ]);
  assert.ok(browserArtifacts['packages/common-utils/dist/types.js']);
  await save('browser-common-build.json', {
    command: [build.command, ...build.args],
    cwd: build.options.cwd,
    environment: build.options.env,
    startedAt: buildStartedAt,
    completedAt: new Date().toISOString(),
    exitCode: 0,
    sourceFiles: manifest.entries.filter(entry =>
      entry.path.startsWith('packages/common-utils/'),
    ),
    artifacts: browserArtifacts,
  });
  const packageInfo = await imageInfo(packageImage);
  assert.equal(
    packageInfo.Config.Labels['io.clicksec.packaged-proof.source'],
    sourceIdentity(manifest.entries, 'package'),
  );
  const appInfo = await imageInfo(appImage);
  const originManifestPath =
    process.env.CLICKSEC_INSTALLATION_APP_ORIGIN_MANIFEST;
  const originBytes = originManifestPath
    ? await readFile(resolve(originManifestPath))
    : undefined;
  const appSourceBinding = assertAppSourceBinding(
    appInfo,
    manifest,
    appImage,
    originBytes ? JSON.parse(originBytes) : manifest,
  );
  if (originBytes) appSourceBinding.originManifestSHA256 = digest(originBytes);
  const supportImages = {};
  for (const key of ['CH', 'MONGO', 'RUSTFS']) {
    const value = process.env[`CLICKSEC_INSTALLATION_${key}_IMAGE`];
    assert.match(value ?? '', /^sha256:[a-f0-9]{64}$/u);
    const info = await imageInfo(value);
    supportImages[key] = { id: info.Id, labels: info.Config.Labels };
  }
  await docker(['image', 'tag', packageImage, `${repository}:base`]);
  assert.equal((await imageInfo(`${repository}:base`)).Id, packageImage);
  for (const binding of publicBinds) {
    const entry = manifest.entries.find(
      value => value.path === binding.sourcePath,
    );
    const bytes = await readFile(join(root, binding.sourcePath));
    assert.equal(digest(bytes), entry.sha256);
    await writeFile(binding.copy, bytes, { mode: 0o644, flag: 'wx' });
  }
  await verifyPublicBinds();
  await save(
    'public-bind-source-hashes.json',
    publicBinds.map(binding => ({
      ...binding,
      sha256: manifest.entries.find(value => value.path === binding.sourcePath)
        .sha256,
    })),
  );
  for (const [name, version] of [
    ['prior', '0.154.0'],
    ['candidate', '0.167.0'],
  ]) {
    const file = join(output, `${name}.Dockerfile`);
    await writeFile(
      file,
      `FROM ${repository}:base\nENV CLICKSEC_IMAGE_SERVICE_VERSION=${version}\n`,
      { mode: 0o600 },
    );
    const log = await docker([
      'build',
      '--pull=false',
      '--provenance=false',
      '-f',
      file,
      '-t',
      `${repository}:${name}`,
      output,
    ]);
    await saveText(`${name}-image-build.log`, log);
    const info = await imageInfo(`${repository}:${name}`);
    const reference = info.RepoDigests.find(value =>
      value.startsWith(repository + '@'),
    );
    assert.ok(reference, 'Immutable locally built repo digest is required');
    imageVersions[name] = {
      id: info.Id,
      reference,
      digest: reference.split('@')[1],
      reportedVersion: version,
    };
  }
  await save('image-provenance.json', {
    head: manifest.head,
    app: {
      id: appInfo.Id,
      labels: appInfo.Config.Labels,
      sourceBinding: appSourceBinding,
    },
    package: { id: packageInfo.Id, labels: packageInfo.Config.Labels },
    supportImages,
    imageVersions,
    limitation:
      'Image rollout layers vary only reported image service.version over the unchanged accepted production Collector binary.',
  });
  await writeOverlay();
  assert.equal(
    (
      await docker([
        'ps',
        '-aq',
        '--filter',
        `label=com.docker.compose.project=${project}`,
      ])
    ).trim(),
    '',
    'Deployment must be new',
  );
  created = true;
  await dc('config', '-q');
  await dc(
    'up',
    '-d',
    '--no-build',
    '--pull',
    'never',
    'app',
    'db',
    'ch-server',
    'rustfs',
  );
  await waitFor(
    async () =>
      (await fetch(`${apiUrl}/health`, { signal: AbortSignal.timeout(3000) }))
        .ok,
    'Packaged production API health',
  );
  const installation = await request('/installation', undefined, 'GET');
  assert.equal(installation.isTeamExisting, false);
  await save('fresh-installation.json', installation);
  const registration = await fetch(`${apiUrl}/register/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `${run}@example.invalid`,
      password,
      confirmPassword: password,
    }),
    // Registration awaits shipped default-source setup and password authentication.
    // Send it exactly once; an aborted request may already have created the owner.
    signal: AbortSignal.timeout(60_000),
  });
  assert.equal(registration.status, 200);
  cookie = registration.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  secrets.push(cookie, cookie.slice(cookie.indexOf('=') + 1));
  team = await request('/team', undefined, 'GET');
  const owner = await request('/me', undefined, 'GET');
  accessKey = owner.accessKey;
  assert.ok(team.apiKey && accessKey);
  secrets.push(team.apiKey, accessKey);
  connection = await request('/connections', {
    name: run,
    host: 'http://ch-server:8123',
    username: 'default',
    password: clickhousePassword,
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
  for (const [service, role, definitionKey] of [
    ['otel-collector', 'gateway', 'gateway'],
    ['otel-collector-edge', 'edge', 'edge'],
  ]) {
    const instanceUid = randomBytes(16).toString('hex');
    const enrollment = await request(
      '/team/enrollment-tokens',
      { instanceUid, role, expiresInMinutes: 60 },
      'POST',
      201,
    );
    assert.equal(enrollment.instanceUid, instanceUid);
    assert.equal(enrollment.role, role);
    secrets.push(enrollment.token);
    definition[definitionKey] = {
      OPAMP_AGENT_INSTANCE_ID: instanceUid,
      OPAMP_AGENT_AUTH: enrollment.token,
      ...(role === 'edge' ? { EDGE_INGESTION_API_KEY: team.apiKey } : {}),
    };
    await save(`enrollment-${role}.json`, {
      ...enrollment,
      token: '<private-fixture-value>',
      service,
    });
  }
  definition.app.HYPERDX_API_KEY = team.apiKey;
  await writeOverlay();
  await dc(
    'up',
    '-d',
    '--no-build',
    '--pull',
    'never',
    'app',
    'otel-collector',
    'otel-collector-edge',
  );
  initialAgents = await applied();
  // Retain the enrollment identities, switch the already-enrolled agents to their team credential.
  for (const key of ['gateway', 'edge'])
    definition[key].OPAMP_AGENT_AUTH = team.apiKey;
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
      for await (const chunk of req) {
        body += chunk;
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
    } catch (error) {
      actions.push({ path: '/notification', error: redact(error.message) });
      res.writeHead(500).end();
    }
  });
  const receiverPort = await listen(receiver, host);
  definition.app.WEBHOOK_HOSTNAME_ALLOWLIST = host;
  await writeOverlay();
  await dc(
    'up',
    '-d',
    '--no-deps',
    '--no-build',
    '--pull',
    'never',
    '--force-recreate',
    'app',
    'otel-collector',
    'otel-collector-edge',
  );
  await applied(initialAgents);
  const fleet = await request('/fleet-config', undefined, 'GET');
  await request(
    '/fleet-config',
    {
      expectedVersion: fleet.version,
      content: {
        image: {
          repository,
          digest: imageVersions.prior.digest,
          expectedServiceVersion: '0.154.0',
        },
        service: { telemetry: { logs: { level: 'info' } } },
      },
      reason: 'Establish packaged image last-known-good',
    },
    'PUT',
  );
  const baseline = await rollout('rollout', fleet.version + 1);
  assert.equal(baseline.completed, true);
  result = {
    status: 'running',
    output,
    project,
    run,
    baselineFleetVersion: fleet.version + 1,
  };
  await save('baseline-image-rollout.json', baseline);
  const webhook = await request('/webhooks', {
    name: REFERENCE_WEBHOOK_NAME,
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
  const savedSearch = await request(
    '/saved-search',
    integratedSearchDefinition({ source: source.id, select, predicate }),
  );
  const initial = await producer.produce('ui-initial');
  const filtered = await producer.produce('ui-filtered');
  const session = {
    baseURL,
    cookie,
    run,
    sourceId: source.id,
    sourceName: source.name,
    savedSearchId: savedSearch.id ?? savedSearch._id,
    webhookId: webhook.data._id,
    predicate,
    select,
    initial,
    filtered,
    packagedRecovery: true,
  };
  const authControls = [];
  for (const [url, options] of [
    [`${apiUrl}/me`, {}],
    [
      `http://127.0.0.1:${ports.ingest}/v1/logs`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(initial && events.get(initial.id).payload),
      },
    ],
  ]) {
    const response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(3000),
    });
    assert.ok([401, 403].includes(response.status));
    authControls.push({ url, status: response.status });
  }
  await save('authentication-controls.json', authControls);
  controller = createServer((req, res) => {
    controllerOwner
      .run(async () => {
        try {
          assert.ok(req.url.startsWith(`/${nonce}/`));
          const path = req.url.slice(nonce.length + 1);
          let raw = '';
          for await (const chunk of req) {
            raw += chunk;
            assert.ok(raw.length < 8192);
          }
          const body = raw ? JSON.parse(raw) : {};
          let value;
          if (req.method === 'GET' && path === '/session') value = session;
          else if (req.method === 'POST' && path === '/produce')
            value = await producer.produce(
              body.id,
              queryAccountingOnly ? body.timestamp : undefined,
            );
          else if (req.method === 'POST' && path === '/prepare-event')
            value = producer.prepare(body.id);
          else if (req.method === 'POST' && path === '/deliver-event')
            value = await producer.deliver(body.id);
          else if (
            queryAccountingOnly &&
            req.method === 'POST' &&
            path === '/query-outage'
          ) {
            assert.equal(typeof body.down, 'boolean');
            await dc(body.down ? 'stop' : 'start', 'ch-server');
            if (!body.down)
              await waitFor(async () => {
                try {
                  return (await search()).data.length > 0;
                } catch {
                  return false;
                }
              }, 'Query storage returns');
            value = { down: body.down, at: new Date().toISOString() };
          } else if (
            queryAccountingOnly &&
            req.method === 'POST' &&
            path === '/redeliver-event'
          ) {
            assert.ok(
              events.has(body.id),
              "Only this run's original synthetic payload may repeat",
            );
            value = await accepted(body.id);
            await waitFor(
              async () =>
                (await search()).data.filter(row => row.event_id === body.id)
                  .length === 2,
              'Both physical copies are queryable',
            );
            value = {
              id: body.id,
              physicalCopies: 2,
              payloadSha256: value.payloadSha256,
            };
          } else if (req.method === 'POST' && path === '/snapshot')
            value = await history(body.id);
          else if (req.method === 'POST' && path === '/evaluate') {
            await evaluate(body.expectedBoundary);
            value = await history(body.id);
          } else if (req.method === 'POST' && path === '/recover')
            value = await recover(body.stage);
          else if (req.method === 'POST' && path === '/restart-alert') {
            const before = await history(body.id);
            const configHash = digest(await readFile(overlay));
            await dc('restart', 'app');
            await waitFor(
              async () =>
                (
                  await fetch(`${baseURL}/api/health`, {
                    signal: AbortSignal.timeout(3000),
                  })
                ).ok,
              'Packaged app restarts within real alert minute',
              40_000,
            );
            const after = await history(body.id);
            assert.deepEqual(after, before);
            assert.equal(digest(await readFile(overlay)), configHash);
            value = { retained: true };
            await save('alert-restart-retention.json', {
              before,
              after,
              configurationSha256: configHash,
            });
          } else if (req.method === 'POST' && path === '/prepare-trigger') {
            await waitFor(
              () => Date.now() % 60_000 < 10_000,
              'Fresh real scheduler minute',
              75_000,
            );
            triggerBoundary = Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
            const values = [];
            for (const id of ['ui-alert-first', 'ui-alert-second'])
              values.push(
                await producer.produce(
                  id,
                  String(
                    BigInt(triggerBoundary - 59_000) * 1_000_000n +
                      BigInt(values.length),
                  ),
                ),
              );
            value = {
              boundary: triggerBoundary,
              from: new Date(triggerBoundary - 60_000).toISOString(),
              to: new Date(triggerBoundary).toISOString(),
              events: values,
            };
          } else if (req.method === 'POST' && path === '/await-trigger') {
            assert.ok(triggerBoundary);
            await waitFor(
              () => Date.now() >= triggerBoundary + 1000,
              'Trigger minute closes',
              75_000,
            );
            assert.equal(
              Math.floor(Date.now() / 60_000) * 60_000,
              triggerBoundary,
            );
            value = { boundary: triggerBoundary };
          } else if (req.method === 'POST' && path === '/evaluate-next') {
            assert.ok(triggerBoundary);
            await waitFor(
              () => Date.now() >= triggerBoundary + 61_000,
              'Adjacent recovery minute closes',
              75_000,
            );
            await evaluate(triggerBoundary + 60_000);
            value = await history(body.id);
          } else throw new Error('Unsupported owned command');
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
            .writeHead(500, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: redact(error.message) }));
        }
      })
      .catch(error => {
        actions.push({ path: redact(req.url), error: redact(error.message) });
        if (!res.destroyed && !res.headersSent) res.writeHead(503).end();
      });
  });
  const controlPort = await listen(controller);
  await save('installation-resources.json', {
    project,
    run,
    apiUrl,
    baseURL,
    sourceId: source.id,
    connectionId: connection.id,
    ownerId: owner.id,
    savedSearchId: session.savedSearchId,
    initialAgents,
  });
  assert.deepEqual(
    await artifactHashes(root, ['packages/common-utils/dist']),
    browserArtifacts,
  );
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
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
        DOTENV_CONFIG_PATH: '/dev/null',
        CLICKSEC_RELEASE_CONTROL_URL: `http://127.0.0.1:${controlPort}/${nonce}`,
        CLICKSEC_RELEASE_BROWSER_OUTPUT: join(output, 'browser'),
        ...(queryAccountingOnly
          ? { CLICKSEC_RELEASE_QUERY_ACCOUNTING: '1' }
          : {}),
        ...(originManifestPath
          ? {
              CLICKSEC_RELEASE_APP_ORIGIN_MANIFEST: resolve(originManifestPath),
            }
          : {}),
      },
      timeout: 2100_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  ).catch(async error => {
    await saveText(
      'browser-run.log',
      (error.stdout ?? '') + (error.stderr ?? ''),
    );
    throw error;
  });
  await saveText('browser-run.log', browser.stdout + browser.stderr);
  const browserEvidence = JSON.parse(
    await readFile(
      join(
        output,
        queryAccountingOnly
          ? 'browser/query-accounting.json'
          : 'browser/integrated-journey.json',
      ),
      'utf8',
    ),
  );
  assert.equal(browserEvidence.status, 'passed');
  if (!queryAccountingOnly) {
    assert.equal(browserEvidence.alertRestartRetained, true);
    assert.deepEqual(
      stages.map(value => value.stage),
      RECOVERY_STAGES,
    );
  }
  const rows = await search();
  assert.ok(
    rows.data.length < 2000,
    'Complete physical-row accounting must not truncate',
  );
  const journey = {
    status: 'passed',
    sourceId: source.id,
    dashboardId: browserEvidence.dashboardId,
    detectionId: browserEvidence.detectionId,
    browser: browserEvidence,
  };
  const accounting = reconcileProducer(rows.data, attempts);
  const integratedAccounting = queryAccountingOnly
    ? undefined
    : verifyIntegratedJourney({
        journey,
        attempts,
        rows: rows.data,
        receipts,
      });
  const finalAgents = await applied(initialAgents);
  const finalDeployment = await snapshot('deployment-final.json');
  assert.equal(
    finalDeployment['otel-collector-edge'].image,
    imageVersions.prior.id,
  );
  const served = await fetch(`${baseURL}/__ENV.js`);
  assert.equal(served.status, 200);
  await saveText('served-runtime-env.js', await served.text());
  verifyCandidateSources(root, manifest);
  assert.deepEqual(
    await artifactHashes(root, ['packages/common-utils/dist']),
    browserArtifacts,
  );
  result = {
    ...result,
    status: 'passed',
    head: manifest.head,
    appImage,
    packageImage,
    imageVersions,
    sourceId: source.id,
    journey,
    stages: stages.map(value => value.stage),
    accounting,
    integratedAccounting,
    finalAgents,
    limits: [
      'Local single-node reference/dev package; no guest/host reboot or production cutover.',
      'Collector image layers change reported service.version, not the unchanged accepted Collector binary; no database downgrade is claimed.',
      'Retained delivery is at least once, not exactly once.',
      'Prior runtime coverage carried unchanged; held archive/keystore security lane is not accessed.',
      queryAccountingOnly
        ? 'Focused unread accounting and same-Query dashboard ownership; full milestone 2 remains open.'
        : 'Shared-live newest-page eviction recovery remains outside scope.',
    ],
  };
  await save('physical-rows.json', rows);
} catch (error) {
  failure = error;
  await save('failure.json', {
    error: redact(error.stack),
    stages: stages.map(value => value.stage),
  });
} finally {
  await close(controller);
  await controllerOwner.drain(); // No abandoned actuation may race teardown.
  await close(receiver);
  if (created) {
    const cleanupErrors = await runCleanupSteps([
      async () => {
        if (paused) {
          await dc('unpause', 'ch-server');
          paused = false;
        }
      },
      async () =>
        saveText(
          'deployment-logs.log',
          await dc(
            'logs',
            '--no-color',
            ...DEFAULT_SERVICES.filter(service => service !== 'db'),
          ),
        ),
      async () => {
        const ids = (await dc('ps', '-aq', 'db'))
          .trim()
          .split(/\s+/u)
          .filter(Boolean);
        assert.equal(ids.length, 1);
        const info = JSON.parse(await docker(['inspect', ids[0]]))[0];
        assert.equal(info.Config.Labels['com.docker.compose.project'], project);
        await save(
          'mongo-log-summary.json',
          mongoLogSummary(
            await docker(['logs', ids[0]], composeEnv, undefined, true),
          ),
        );
      },
      async () => {
        // Recheck ownership in this step even if a preceding diagnostic failed.
        const ids = (await dc('ps', '-aq'))
          .trim()
          .split(/\s+/u)
          .filter(Boolean);
        if (ids.length) {
          const all = JSON.parse(await docker(['inspect', ...ids]));
          for (const info of all)
            assert.equal(
              info.Config.Labels['com.docker.compose.project'],
              project,
            );
        }
        await dc('down', '--volumes', '--remove-orphans');
      },
      async () => {
        for (const args of [
          [
            'ps',
            '-aq',
            '--filter',
            `label=com.docker.compose.project=${project}`,
          ],
          [
            'volume',
            'ls',
            '-q',
            '--filter',
            `label=com.docker.compose.project=${project}`,
          ],
          [
            'network',
            'ls',
            '-q',
            '--filter',
            `label=com.docker.compose.project=${project}`,
          ],
        ])
          assert.equal((await docker(args)).trim(), '');
        await save('cleanup.json', {
          status: 'passed',
          project,
          remainingContainers: [],
          remainingVolumes: [],
          remainingNetworks: [],
          preservedImages: imageVersions,
        });
      },
    ]);
    if (cleanupErrors.length) {
      failure ??= new AggregateError(
        cleanupErrors,
        'Owned cleanup/evidence failure',
      );
      await save('cleanup-failure.json', {
        errors: cleanupErrors.map(error => redact(error.stack)),
      });
    }
  }
  await save('commands.json', commands);
  await save('producer-transcript.json', attempts);
  await save('control-actions.json', actions);
  await save('alert-tasks.json', tasks);
  await save('local-receipts.json', receipts);
}
if (failure) {
  process.stderr.write(`${redact(failure.stack)}\nEvidence: ${output}\n`);
  process.exitCode = 1;
} else {
  await save('packaged-installation-result.json', result);
  process.stdout.write(
    JSON.stringify({
      status: 'passed',
      output,
      head: manifest.head,
      project,
      stages: result.stages,
    }) + '\n',
  );
}
