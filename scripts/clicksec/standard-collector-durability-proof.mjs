#!/usr/bin/env node
// Opt-in owned local fixtures; normal packaged entrypoint/supervisor and real API OpAMP.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { port, stop } from './managed-team-proof-runtime.mjs';
import {
  digest,
  executeDocker,
  sourceIdentity,
  verifyApiArtifacts,
} from './packaged-collector-runtime.mjs';
import {
  verifyCandidateSources,
  verifyCandidateTopology,
} from '../ci/clicksec-isolated-candidate.mjs';
import {
  classifyResponse,
  producerEvent,
  reconcileProducer,
} from './standard-collector-accounting.mjs';
import {
  OWNERSHIP_LABEL,
  DEFAULT_CAPACITY,
  OVERFLOW_CAPACITY,
  DEFAULT_OUTAGE_MS,
  EVIDENCE_ROOT,
  acknowledgeThenKill,
  assertCollectorIdentityBirth,
  assertCollectorGeneration,
  assertCollectorReceipt,
  assertStandardImageCommand,
  issueSupervisorEnrollment,
  assertSupervisorStartupUid,
  assertOwned,
  assertQueueCapacity,
  assertStorageStartupFailure,
  assertSafeManifest,
  retryEvidence,
  captureDockerLogs,
  joinDockerLogStreams,
  assertLogsRetryAfterExpiry,
  sampleProofClock,
  createOutageClockMonitor,
  removeOwnedResource,
  collectorArguments,
  evidenceDirectory,
  submitWithoutAcknowledgement,
  fixtureDataVolumes,
  fixtureVolumeArguments,
  assertDeclaredVolumesCovered,
  assertFixtureMounts,
  mongoReplicaFixture,
  assertMongoPrimary,
  createOwnedVolume,
  observeProductRequest,
  mongoCurrentOpSummary,
  mongoLogSummary,
  mongoDiagnosticScript,
  mongoClientDiagnosticSource,
  PRODUCT_SEARCH_MAX_RESULTS,
  createSearchPacer,
  isTerminalProductError,
  productRateLimitHeaders,
  assertCompleteRawRead,
} from './standard-collector-runtime.mjs';

const execute = promisify(execFile);
const CH_IMAGE =
  'clickhouse/clickhouse-server@sha256:fa394da808cc53f76d0344429421d6c422a6ee85fe7450135c0e3cff4df9bcbb';
const MONGO_IMAGE =
  'mongo@sha256:3b6c281e1c0825d34b28e503b0bc97174132a283eeb79d402bd3893944cf9fd7';

export async function runStandardDurability(
  env = process.env,
  { journey } = {},
) {
  assert.equal(
    env.CLICKSEC_STANDARD_DURABILITY_ISOLATED,
    '1',
    'Explicit disposable-fixture opt-in required',
  );
  assert.ok(
    env.CLICKSEC_STANDARD_CANDIDATE_ROOT,
    'Frozen candidate directory required',
  );
  assert.ok(
    env.CLICKSEC_STANDARD_API_ARTIFACTS,
    'Source-bound compiled API artifact record required',
  );
  const root = resolve(env.CLICKSEC_STANDARD_CANDIDATE_ROOT);
  const image = env.CLICKSEC_STANDARD_COLLECTOR_IMAGE;
  assert.match(
    image ?? '',
    /^sha256:[a-f0-9]{64}$/u,
    'Immutable local package image ID required',
  );
  const scenario = env.CLICKSEC_STANDARD_SCENARIO ?? 'default';
  assert.ok(['default', 'overflow'].includes(scenario));
  const run = `standard-${randomBytes(8).toString('hex')}`;
  const output = evidenceDirectory(env.CLICKSEC_STANDARD_EVIDENCE_ROOT, run);
  await mkdir(EVIDENCE_ROOT, { recursive: true, mode: 0o700 });
  await mkdir(output, { mode: 0o700 });
  const names = Object.fromEntries(
    [
      'ch',
      'mongo',
      'collector',
      'network',
      'queue',
      'supervisor',
      'audit',
      'chData',
      'mongoData',
      'mongoConfig',
    ].map(key => [key, `${run}-${key}`]),
  );
  const dataVolumes = fixtureDataVolumes(names);
  const mongoFixture = mongoReplicaFixture(run);
  const secrets = [
    randomBytes(32).toString('hex'),
    `LocalProof#Aa1${randomBytes(16).toString('hex')}`,
  ];
  const [sessionSecret, password] = secrets;
  const redact = text =>
    secrets
      .filter(Boolean)
      .flatMap(secret => [
        secret,
        Buffer.from(secret).toString('base64'),
        encodeURIComponent(secret),
      ])
      .reduce(
        (value, secret) => value.replaceAll(secret, '<private-fixture-secret>'),
        String(text),
      );
  const save = (name, value) =>
    writeFile(
      join(output, name),
      redact(JSON.stringify(value, null, 2)) + '\n',
      { mode: 0o600 },
    );
  const saveText = (name, value) =>
    writeFile(join(output, name), redact(value), { mode: 0o600 });
  let interrupted;
  let cleaning = false;
  let paused = false;
  let api;
  let apiOutput = '';
  let result;
  let failure;
  const created = [];
  const attempts = [];
  const productRequests = [];
  const searchPacing = [];
  const searchObservations = [];
  const outageClockObservations = [];
  const searchPacer = createSearchPacer({ transcript: searchPacing });
  const stages = [];
  let stage;
  let mongoEval;
  const enterStage = name => {
    const now = process.hrtime.bigint();
    if (stages.length) {
      const previous = stages.at(-1);
      previous.completedAt = new Date().toISOString();
      previous.completedMonotonicNs = String(now);
      previous.elapsedMs =
        Number(now - BigInt(previous.startedMonotonicNs)) / 1e6;
    }
    stage = name;
    stages.push({
      stage: name,
      startedAt: new Date().toISOString(),
      startedMonotonicNs: String(now),
    });
  };
  enterStage('preflight');
  const onInt = () => {
    interrupted = 'SIGINT';
  };
  const onTerm = () => {
    interrupted = 'SIGTERM';
  };
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  const dockerLogs = (...args) => {
    if (interrupted && !cleaning)
      throw new Error(`Interrupted: ${interrupted}`);
    return captureDockerLogs(execute, ['logs', ...args], redact);
  };
  const docker = (...args) => {
    if (interrupted && !cleaning)
      throw new Error(`Interrupted: ${interrupted}`);
    if (args[0] === 'logs')
      return dockerLogs(...args.slice(1)).then(joinDockerLogStreams);
    return executeDocker(execute, args, redact);
  };
  const saveLogCapture = async (name, capture) => {
    await saveText(name, joinDockerLogStreams(capture));
    await saveText(name.replace(/\.log$/u, '-stdout.log'), capture.stdout);
    await saveText(name.replace(/\.log$/u, '-stderr.log'), capture.stderr);
  };
  const inspect = async (kind, name) =>
    JSON.parse(await docker(kind, 'inspect', name))[0];
  const owned = async (kind, name) =>
    assertOwned(await inspect(kind, name), run);
  const boundedFetch = (url, options = {}) =>
    fetch(url, { signal: AbortSignal.timeout(10_000), ...options });
  const waitFor = async (predicate, description, timeout = 120_000) => {
    let last;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (interrupted) throw new Error(`Interrupted: ${interrupted}`);
      if (api && (api.exitCode !== null || api.signalCode !== null))
        throw new Error('Fixture API exited');
      try {
        if (await predicate()) return;
      } catch (error) {
        if (isTerminalProductError(error)) throw error;
        last = redact(error.message);
      }
      await new Promise(done => setTimeout(done, 250));
    }
    throw new Error(`${description}: ${last ?? 'deadline exceeded'}`);
  };
  const mappedPort = async (name, target) =>
    Number((await docker('port', name, target)).split(':').at(-1));
  const requestJson = (url, options = {}, expectedStatus = 200, onResponse) =>
    observeProductRequest(
      boundedFetch,
      url,
      options,
      expectedStatus,
      stage,
      productRequests,
      redact,
      onResponse,
    );
  const createResource = async (kind, name, args) => {
    // Track even an uncertain CLI outcome; cleanup only acts after ownership inspection.
    created.push([kind, name]);
    return docker(...args);
  };
  const inventory = async name => {
    await owned('container', names.collector);
    const info = await inspect('container', names.collector);
    await save(name, {
      id: info.Id,
      state: info.State,
      path: info.Path,
      args: info.Args,
      user: info.Config.User,
      environment: info.Config.Env,
      mounts: info.Mounts,
      ports: info.NetworkSettings.Ports,
    });
  };
  const queueFiles = async name => {
    await owned('volume', names.queue);
    await owned('volume', names.supervisor);
    // Inspect only the owned volumes, read-only and without networking; never host Docker storage.
    created.push(['container', names.audit]);
    const text = await docker(
      'run',
      '--rm',
      '--pull=never',
      '--name',
      names.audit,
      '--label',
      `${OWNERSHIP_LABEL}=${run}`,
      '--network',
      'none',
      '--entrypoint',
      '/bin/sh',
      '--mount',
      `type=volume,src=${names.queue},dst=/queue,readonly`,
      '--mount',
      `type=volume,src=${names.supervisor},dst=/supervisor,readonly`,
      image,
      '-c',
      'ls -lRn /queue; du -k /queue; ls -la /supervisor; for f in /supervisor/*.dat; do if [ -f "$f" ]; then sha256sum "$f"; fi; done',
    );
    await saveText(name, text);
    return text;
  };
  try {
    const manifest = JSON.parse(
      await readFile(join(root, '.clicksec-candidate-manifest.json'), 'utf8'),
    );
    assertSafeManifest(manifest);
    verifyCandidateSources(root, manifest);
    verifyCandidateTopology(root, manifest.topology);
    const artifactRecord = JSON.parse(
      await readFile(env.CLICKSEC_STANDARD_API_ARTIFACTS, 'utf8'),
    );
    await verifyApiArtifacts(root, manifest, artifactRecord);
    const packageIdentity = sourceIdentity(manifest.entries, 'package');
    const packageInfo = JSON.parse(await docker('image', 'inspect', image))[0];
    assert.equal(
      packageInfo.Config.Labels['io.clicksec.packaged-proof.source'],
      packageIdentity,
      'Package image must be bound to frozen candidate sources',
    );
    assertStandardImageCommand(packageInfo);
    // Reject image-level proof overrides too, not just docker-run arguments.
    for (const value of packageInfo.Config.Env ?? [])
      assert.ok(
        !/^(?:CUSTOM_OTELCOL_CONFIG_FILE|CLICKSEC_STANDARD_QUEUE_CAPACITY_BYTES|CLICKSEC_STANDARD_BATCH_FLUSH_TIMEOUT|OTLP_AUTH_TOKEN)=|^HYPERDX_OTEL_BATCH_/u.test(
          value,
        ),
        'Image must not bake proof config overrides',
      );
    await save('candidate.json', {
      head: manifest.head,
      entries: manifest.entries,
      packageIdentity,
      apiArtifactRecord: artifactRecord,
      ownedPathsBefore: {
        'scripts/clicksec/standard-collector-durability-proof.mjs': null,
        'scripts/clicksec/standard-collector-accounting.mjs': null,
        'scripts/clicksec/standard-collector-runtime.mjs': null,
        'scripts/ci/__tests__/standard-collector-durability.test.mjs': null,
      },
    });
    const chInfo = JSON.parse(await docker('image', 'inspect', CH_IMAGE))[0];
    const mongoInfo = JSON.parse(
      await docker('image', 'inspect', MONGO_IMAGE),
    )[0];
    assertDeclaredVolumesCovered(packageInfo, [
      { target: '/var/lib/clicksec/queues/gateway' },
      { target: '/etc/otel/supervisor-data' },
    ]);
    assertDeclaredVolumesCovered(
      chInfo,
      dataVolumes.filter(value => value.service === 'ch'),
    );
    assertDeclaredVolumesCovered(
      mongoInfo,
      dataVolumes.filter(value => value.service === 'mongo'),
    );
    await save('images.json', {
      collector: packageInfo.Id,
      clickhouse: chInfo.Id,
      mongo: mongoInfo.Id,
      declaredVolumes: {
        collector: Object.keys(packageInfo.Config.Volumes ?? {}),
        clickhouse: Object.keys(chInfo.Config.Volumes ?? {}),
        mongo: Object.keys(mongoInfo.Config.Volumes ?? {}),
      },
    });
    enterStage('owned-fixture-creation');
    await createResource('network', names.network, [
      'network',
      'create',
      '--label',
      `${OWNERSHIP_LABEL}=${run}`,
      names.network,
    ]);
    const network = await inspect('network', names.network);
    assertOwned(network, run);
    const gateway = network.IPAM.Config[0].Gateway;
    assert.match(gateway, /^\d+\.\d+\.\d+\.\d+$/u);
    assert.notEqual(gateway, '0.0.0.0');
    for (const name of [
      names.queue,
      names.supervisor,
      ...dataVolumes.map(value => value.name),
    ])
      await createOwnedVolume(createResource, inspect, name, run);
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
          'CLICKHOUSE_PASSWORD=',
          '-e',
          'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',
          ...fixtureVolumeArguments(
            dataVolumes.filter(value => value.service === 'ch'),
          ),
          CH_IMAGE,
        ],
      ],
      [
        names.mongo,
        [
          '-p',
          '127.0.0.1::27017',
          ...fixtureVolumeArguments(
            dataVolumes.filter(value => value.service === 'mongo'),
          ),
          MONGO_IMAGE,
          ...mongoFixture.command,
        ],
      ],
    ])
      await createResource('container', name, [
        'run',
        '-d',
        '--pull=never',
        '--name',
        name,
        '--label',
        `${OWNERSHIP_LABEL}=${run}`,
        '--network',
        names.network,
        ...args,
      ]);
    // Record exact mount attribution before any product readiness gate can fail.
    for (const service of ['ch', 'mongo']) {
      await owned('container', names[service]);
      const info = await inspect('container', names[service]);
      const volumes = dataVolumes.filter(value => value.service === service);
      assertFixtureMounts(info, volumes);
      const evidence = [];
      for (const volume of volumes) {
        const volumeInfo = await inspect('volume', volume.name);
        assertOwned(volumeInfo, run);
        evidence.push({
          name: volume.name,
          target: volume.target,
          labels: volumeInfo.Labels,
        });
      }
      await save(`fixture-${service}-mounts.json`, {
        id: info.Id,
        mounts: info.Mounts,
        ownedVolumes: evidence,
      });
    }
    const chPort = await mappedPort(names.ch, '8123/tcp');
    const mongoPort = await mappedPort(names.mongo, '27017/tcp');
    mongoEval = async script => {
      await owned('container', names.mongo);
      return docker(
        'exec',
        names.mongo,
        'mongosh',
        '--quiet',
        '--host',
        '127.0.0.1',
        '--port',
        '27017',
        '--eval',
        script,
      );
    };
    enterStage('mongo-replica-initialization');
    await waitFor(async () => {
      await mongoEval(mongoFixture.pingScript);
      return true;
    }, 'Owned Mongo ready for replica-set initialization');
    await saveText(
      'mongo-replica-initialization.log',
      await mongoEval(mongoFixture.initializeScript),
    );
    let mongoHello;
    await waitFor(async () => {
      mongoHello = assertMongoPrimary(
        JSON.parse(
          (await mongoEval(mongoFixture.primaryScript))
            .trim()
            .split('\n')
            .at(-1),
        ),
        mongoFixture.replicaSet,
      );
      return true;
    }, 'Owned Mongo writable replica-set primary');
    await save('mongo-replica-primary.json', mongoHello);
    enterStage('mongo-transaction-readiness');
    await saveText(
      'mongo-transaction-readiness.log',
      await mongoEval(mongoFixture.transactionScript),
    );
    await waitFor(
      async () => (await boundedFetch(`http://127.0.0.1:${chPort}/ping`)).ok,
      'Private storage ready',
    );
    const apiPort = await port();
    const opampPort = await port();
    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const opampUrl = `http://${gateway}:${opampPort}`;
    // Fixture-only listener binding: no wildcard host listener, actual compiled API/controller unchanged.
    const start = `const http = require('node:http'); const original = http.Server.prototype.listen; http.Server.prototype.listen = function(port, ...args) { return original.call(this, port, Number(port) === ${opampPort} ? ${JSON.stringify(gateway)} : '127.0.0.1', ...args); }; require(${JSON.stringify(join(root, 'packages/api/build/index.js'))});`;
    enterStage('api-start');
    api = spawn(process.execPath, ['-e', start], {
      cwd: output,
      env: {
        PATH: env.PATH,
        NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
        DOTENV_CONFIG_PATH: '/dev/null',
        NODE_ENV: 'test',
        PORT: String(apiPort),
        OPAMP_PORT: String(opampPort),
        FRONTEND_URL: env.CLICKSEC_STANDARD_FRONTEND_URL ?? apiUrl,
        MONGO_URI: mongoFixture.uri(mongoPort),
        EXPRESS_SESSION_SECRET: sessionSecret,
        USAGE_STATS_ENABLED: 'false',
        RUN_SCHEDULED_TASKS_EXTERNALLY: 'true',
        WEBHOOK_HOSTNAME_ALLOWLIST: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    api.on('error', error => {
      apiOutput += redact(error.message);
    });
    api.stdout.on('data', data => {
      apiOutput += redact(data);
    });
    api.stderr.on('data', data => {
      apiOutput += redact(data);
    });
    enterStage('api-health');
    await waitFor(
      async () => (await requestJson(`${apiUrl}/health`)).body?.data === 'OK',
      'Compiled product API ready',
    );
    enterStage('mongo-host-client-diagnostics');
    const clientDiagnostic = await execute(
      process.execPath,
      ['-e', mongoClientDiagnosticSource(root, mongoFixture.uri(mongoPort))],
      {
        cwd: output,
        env: {
          PATH: env.PATH,
          DOTENV_CONFIG_PATH: '/dev/null',
          NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
        },
        timeout: 25_000,
      },
    ).catch(async error => {
      await saveText('mongo-host-clients.jsonl', error.stdout ?? '');
      throw error;
    });
    await saveText('mongo-host-clients.jsonl', clientDiagnostic.stdout);
    enterStage('api-database-readiness');
    const installation = await requestJson(`${apiUrl}/installation`);
    assert.equal(
      installation.body?.isTeamExisting,
      false,
      'Supported installation route must query the fresh fixture database',
    );
    await save('installation-before-registration.json', installation.body);
    enterStage('registration');
    const registration = await requestJson(`${apiUrl}/register/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: `${run}@example.invalid`,
        password,
        confirmPassword: password,
      }),
    });
    const cookie = registration.response.headers
      .get('set-cookie')
      ?.split(';')[0];
    assert.ok(
      cookie,
      'Registration must establish an authenticated product session',
    );
    secrets.push(cookie, cookie.slice(cookie.indexOf('=') + 1));
    const request = async (path, body, method = 'POST', expectedStatus = 200) =>
      (
        await requestJson(
          `${apiUrl}${path}`,
          {
            method,
            headers: { cookie, 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          },
          expectedStatus,
        )
      ).body;
    enterStage('product-setup');
    const team = await request('/team', undefined, 'GET');
    const profile = await request('/me', undefined, 'GET');
    assert.ok(team.apiKey && profile.accessKey);
    secrets.push(team.apiKey, profile.accessKey);
    const connection = await request('/connections', {
      name: run,
      host: `http://127.0.0.1:${chPort}`,
      username: 'proof',
      password: '',
    });
    // Collector's own shipped migration creates the table; no inserted test rows or schema overlay.
    const instanceId = randomBytes(16).toString('hex');
    enterStage('supervisor-enrollment');
    const enrollment = await issueSupervisorEnrollment(request, instanceId);
    secrets.push(enrollment.token);
    await save('supervisor-enrollment.json', {
      id: enrollment.id,
      instanceUid: enrollment.instanceUid,
      role: enrollment.role,
      expiresAt: enrollment.expiresAt,
      credential: '<private-instance-bound-enrollment-token>',
    });
    let supervisorAuth = enrollment.token;
    const collectorPorts = {
      ingest: await port(),
      health: await port(),
      metrics: await port(),
    };
    assert.equal(
      new Set([apiPort, opampPort, ...Object.values(collectorPorts)]).size,
      5,
      'Fixture listener ports must be distinct',
    );
    const createCollector = async (generationName, queueReadOnly = false) => {
      if (!created.some(([, name]) => name === names.collector))
        created.push(['container', names.collector]);
      await docker(
        ...collectorArguments({
          run,
          names,
          image,
          token: supervisorAuth,
          instanceId,
          opampUrl,
          scenario,
          ports: collectorPorts,
          queueReadOnly,
        }),
      );
      const info = await inspect('container', names.collector);
      const generation = {
        name: generationName,
        id: info.Id,
        startedAt: info.State?.StartedAt,
        queueReadOnly,
      };
      // Only intentional negative startup scenarios can be observed after exit.
      if (['recreated-outage', 'readonly-storage'].includes(generationName))
        assertCollectorIdentityBirth(info, generation, run);
      else assertCollectorGeneration(info, generation, run);
      await save(`collector-generation-${generationName}.json`, generation);
      return { ...generation, ...collectorPorts };
    };
    enterStage('collector-start');
    let collector = await createCollector('initial');
    const applied = async name => {
      enterStage(name.replace('.json', ''));
      // Bind every poll to this actual container, not the reused Docker name or UID.
      const generation = { ...collector };
      let receipt;
      let lastInventory;
      let lastLogs;
      try {
        await waitFor(async () => {
          const before = await inspect('container', names.collector);
          assertCollectorGeneration(before, generation, run);
          lastLogs = await docker('logs', generation.id);
          // No startup yet is retryable; an actual wrong persisted UID is terminal.
          assertSupervisorStartupUid(lastLogs, instanceId);
          lastInventory = await request('/agents', undefined, 'GET');
          const healthBinding = before.NetworkSettings.Ports['13133/tcp'];
          assert.equal(healthBinding?.length, 1);
          assert.equal(healthBinding[0].HostIp, '127.0.0.1');
          assert.equal(Number(healthBinding[0].HostPort), generation.health);
          const childResponse = await boundedFetch(
            `http://127.0.0.1:${generation.health}/`,
          );
          const info = await inspect('container', names.collector);
          receipt = assertCollectorReceipt({
            info,
            generation,
            run,
            logs: lastLogs,
            body: lastInventory,
            instanceId,
            childHealthy: childResponse.ok,
          });
          receipt.observedAt = new Date().toISOString();
          receipt.containerState = info.State;
          return true;
        }, 'New owned supervisor startup, fresh OpAMP applied health receipt, and healthy child');
      } finally {
        if (lastInventory)
          await save(
            name.replace('.json', '-last-inventory.json'),
            lastInventory,
          );
        if (lastLogs !== undefined)
          await saveText(name.replace('.json', '-startup.log'), lastLogs);
      }
      // Success artifacts are written only after the whole generation-bound conjunction.
      await save(name, receipt.agent);
      await save(name.replace('.json', '-actual-uid.json'), receipt.startup);
      await save(name.replace('.json', '-receipt.json'), receipt);
    };
    await applied('opamp-initial.json');
    const tokenInventory = await request(
      '/team/enrollment-tokens',
      undefined,
      'GET',
    );
    const usedEnrollment = tokenInventory.data?.find(
      value => value.id === enrollment.id,
    );
    assert.ok(
      usedEnrollment?.lastUsedAt,
      'Actual API must record use of the issued bootstrap enrollment credential',
    );
    assert.equal(usedEnrollment.instanceUid, instanceId);
    assert.equal(usedEnrollment.role, 'gateway');
    await save('supervisor-enrollment-used.json', usedEnrollment);
    // Only now is the current team key valid for this known enrolled instance.
    // All later recreations preserve its actual supervisor identity volume.
    supervisorAuth = team.apiKey;
    await inventory('runtime-initial.json');
    const source = await request('/sources', {
      name: run,
      kind: 'log',
      connection: connection.id,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      defaultTableSelectExpression: 'Timestamp,Body,ServiceName,LogAttributes',
      bodyExpression: 'Body',
      serviceNameExpression: 'ServiceName',
    });
    assert.ok(source.id && connection.id);
    const searchBody = {
      sourceId: source.id,
      startTime: new Date(Date.now() - 3 * 3600_000).toISOString(),
      endTime: new Date(Date.now() + 3600_000).toISOString(),
      where: `LogAttributes['proof.run']='${run}'`,
      whereLanguage: 'sql',
      select:
        "LogAttributes['proof.event_id'] AS event_id, Body AS body, toString(toUnixTimestamp64Nano(Timestamp)) AS event_ns, LogAttributes['clicksec.team_id'] AS trusted_team, LogAttributes['clicksec.event_id'] AS trusted_event, LogAttributes['clicksec.replay_command_id'] AS replay_command",
      maxResults: PRODUCT_SEARCH_MAX_RESULTS,
    };
    await save('product-resources.json', {
      teamId: team._id,
      connectionId: connection.id,
      sourceId: source.id,
      instanceId,
      apiUrl,
      opampUrl,
      searchBody,
    });
    const search = async (token, deadline) => {
      await searchPacer.wait(deadline);
      return (
        await requestJson(
          `${apiUrl}/api/v2/search`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(searchBody),
          },
          200,
          response => searchPacer.observe(response),
        )
      ).body;
    };
    const authControls = [];
    for (const token of [null, 'invalid-private-search-token']) {
      await searchPacer.wait();
      const response = await boundedFetch(`${apiUrl}/api/v2/search`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify(searchBody),
      });
      searchPacer.observe(response);
      assert.ok(
        [401, 403].includes(response.status),
        'Invalid search auth must fail closed',
      );
      authControls.push({
        kind: 'search',
        credential: token === null ? 'absent' : 'invalid',
        status: response.status,
        rateLimitHeaders: productRateLimitHeaders(response),
        body: await response.text(),
      });
    }
    await save('search-auth-controls.json', authControls);
    const metrics = async name => {
      const text = await (
        await boundedFetch(`http://127.0.0.1:${collector.metrics}/metrics`)
      ).text();
      assertQueueCapacity(text, scenario);
      await saveText(name, text);
      return text;
    };
    await metrics('metrics-initial.txt');
    const base = BigInt(Date.now()) * 1_000_000n;
    const events = new Map();
    const event = (id, padding = '', timestamp) => {
      if (!events.has(id))
        events.set(
          id,
          producerEvent(
            run,
            id,
            timestamp ??
              String(
                id === 'late'
                  ? base - 2n * 3600n * 1_000_000_000n + 123n
                  : base + BigInt(events.size) + 123n,
              ),
            padding,
          ),
        );
      return events.get(id);
    };
    const send = async (
      id,
      { token = team.apiKey, padding = '', timeout = 10_000, timestamp } = {},
    ) => {
      const value = event(id, padding, timestamp);
      const attempt = {
        ...value,
        authenticated: token === team.apiKey,
        attemptedAt: new Date().toISOString(),
      };
      try {
        const response = await boundedFetch(
          `http://127.0.0.1:${collector.ingest}/v1/logs`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(token === null ? {} : { authorization: token }),
            },
            body: JSON.stringify(value.payload),
            signal: AbortSignal.timeout(timeout),
          },
        );
        attempt.status = response.status;
        attempt.response = await response.text();
        attempt.outcome = classifyResponse(response.status, attempt.response);
      } catch (error) {
        attempt.outcome = 'ambiguous';
        attempt.transportError = redact(error.message);
      }
      attempt.completedClock = sampleProofClock();
      attempt.completedAt = attempt.completedClock.wallAt;
      attempt.completedMonotonicNs = attempt.completedClock.afterNs;
      attempts.push(attempt);
      return attempt;
    };
    const accepted = async (id, options) => {
      const attempt = await send(id, options);
      assert.equal(
        attempt.outcome,
        'accepted',
        `Expected genuine ACK for ${id}: ${redact(attempt.response)}`,
      );
      return attempt;
    };
    enterStage('producer-auth-and-initial-delivery');
    for (const [id, token] of [
      ['no-auth', null],
      ['wrong-auth', 'invalid-private-ingest-token'],
    ])
      assert.equal(
        (await send(id, { token })).outcome,
        'refused-auth',
        'Invalid ingestion auth must fail closed',
      );
    for (const id of ['first', 'late', 'duplicate', 'duplicate'])
      await accepted(id);
    const snapshot = async name => {
      enterStage(name);
      let body, accounting;
      const deadline = Date.now() + 120_000;
      await waitFor(async () => {
        body = await search(profile.accessKey, deadline);
        // Retain genuine successful responses even when empty/partial or when
        // accounting fails; HTTP400/429 never enter this physical-row ledger.
        searchObservations.push({
          snapshot: name,
          completedAt: new Date().toISOString(),
          response: body,
        });
        await save(`${name}-last-response.json`, body);
        assertCompleteRawRead(body, searchBody.maxResults);
        accounting = reconcileProducer(body.data, attempts);
        return true;
      }, `Authenticated raw product read ${name}`);
      await save(`${name}.json`, body);
      await save(`${name}-accounting.json`, accounting);
      return accounting;
    };
    await snapshot('before-outage');
    enterStage('storage-outage-and-retained-recreation');
    await owned('container', names.ch);
    await docker('pause', names.ch);
    paused = true;
    assert.equal((await inspect('container', names.ch)).State.Paused, true);
    let retryAfterDrainId;
    let outageDurationEvidence;
    const outageFirst = await accepted('queued-first');
    if (scenario === 'overflow') {
      // Every normal-sized offer fits individually. Refusal must come from accumulated
      // admitted pending/in-flight bytes, not merely from an oversized single request.
      const normalPadding = 'x'.repeat(8192);
      let refused;
      let admitted = 0;
      for (let i = 0; i < 128; i++) {
        const offer = await send(`saturation-${i}`, { padding: normalPadding });
        if (offer.outcome === 'refused-admission') {
          refused = offer;
          break;
        }
        assert.equal(
          offer.outcome,
          'accepted',
          'Saturation offers must have genuine known admission results',
        );
        admitted += 1;
      }
      assert.ok(
        admitted > 0 && refused,
        'Normal-sized accumulated offers must actually saturate the byte queue',
      );
      assert.ok(
        Buffer.byteLength(JSON.stringify(refused.payload)) < OVERFLOW_CAPACITY,
        'A refused saturation request must fit individually in an empty queue',
      );
      retryAfterDrainId = refused.id;
      const stillFull = await send(retryAfterDrainId);
      assert.equal(
        stillFull.outcome,
        'refused-admission',
        'Retry while backend is still down must expose backpressure',
      );
      await save('overflow-admission.json', {
        capacityBytes: OVERFLOW_CAPACITY,
        normalPayloadBytes: Buffer.byteLength(JSON.stringify(refused.payload)),
        admittedNormalOffers: admitted,
        refused,
        refusedRetry: stillFull,
        metrics: await metrics('metrics-saturation.txt'),
      });
    } else {
      const clockMonitor = createOutageClockMonitor(outageFirst.completedClock);
      const observeOutageClock = () => {
        const sample = sampleProofClock();
        const observation = { ...sample, continuity: 'pending' };
        outageClockObservations.push(observation);
        try {
          Object.assign(observation, clockMonitor.observe(sample), {
            continuity: 'consistent',
          });
        } catch (error) {
          observation.continuity = 'failed';
          observation.error = redact(error.message);
          throw error;
        }
        return observation;
      };
      for (let i = 0; i < 12; i++) await accepted(`queued-${i}`);
      const earlyMetrics = await metrics('metrics-outage-early.txt');
      let nextSampleAt = Date.now() + 30_000;
      let sample = 0;
      await waitFor(
        async () => {
          observeOutageClock();
          if (Date.now() >= nextSampleAt) {
            await metrics(`metrics-outage-sample-${sample++}.txt`);
            nextSampleAt = Date.now() + 30_000;
          }
          return (
            process.hrtime.bigint() -
              BigInt(outageFirst.completedMonotonicNs) >=
            BigInt(DEFAULT_OUTAGE_MS) * 1_000_000n
          );
        },
        'Default storage outage exceeds the previous 300-second retry expiry',
        DEFAULT_OUTAGE_MS + 30_000,
      );
      const lateMetrics = await metrics('metrics-outage-late.txt');
      const retryLogs = await dockerLogs(collector.id);
      await saveLogCapture('collector-outage-retries.log', retryLogs);
      let afterExpiryLogs;
      let postExpiryReceipt;
      const retryObservations = [];
      // Docker --since filters transport chunks, not Collector JSON timestamps.
      // Capture both complete raw channels, then gate on each whole logs-signal
      // record's own timestamp. Never reconstruct fragmented/interleaved JSON.
      // Keep the >=330s minimum and the existing finite90s jitter allowance.
      try {
        await waitFor(
          async () => {
            assertCollectorGeneration(
              await inspect('container', names.collector),
              collector,
              run,
            );
            afterExpiryLogs = await dockerLogs(collector.id);
            const clock = observeOutageClock();
            const observedAt = clock.wallAt;
            assertCollectorGeneration(
              await inspect('container', names.collector),
              collector,
              run,
            );
            const observation = {
              observedAt,
              completeLogsRetryDecisions: retryEvidence('', afterExpiryLogs)
                .retryLogAttempts,
              genuinePostExpiryLogsRetry: false,
            };
            retryObservations.push(observation);
            postExpiryReceipt = assertLogsRetryAfterExpiry(
              afterExpiryLogs,
              outageFirst.completedAt,
              observedAt,
            );
            postExpiryReceipt.clock = clock;
            observation.genuinePostExpiryLogsRetry = true;
            return true;
          },
          'Complete ClickHouse logs failed-export/retry decision after outage ACK plus300 seconds (bounded backoff jitter)',
          90_000,
        );
      } finally {
        if (afterExpiryLogs)
          await saveLogCapture(
            'collector-retries-after-300s.log',
            afterExpiryLogs,
          );
        await save('post-expiry-retry-observations.json', retryObservations);
      }
      await save('post-expiry-logs-retry-receipt.json', {
        generation: { ...collector },
        ...postExpiryReceipt,
        rawArtifacts: {
          stdout: 'collector-retries-after-300s-stdout.log',
          stderr: 'collector-retries-after-300s-stderr.log',
        },
      });
      const early = retryEvidence(earlyMetrics, '');
      const late = retryEvidence(lateMetrics, retryLogs);
      const afterPriorExpiry = {
        ...retryEvidence(lateMetrics, ''),
        retryLogAttempts: postExpiryReceipt.records.length,
        records: postExpiryReceipt.records,
      };
      assert.ok(
        late.retryLogAttempts >= 2,
        'Outage must expose genuine repeated complete ClickHouse logs retry decisions',
      );
      assert.ok(
        afterPriorExpiry.retryLogAttempts >= 1,
        'Logs exporter must report a complete failed-export/retry decision after outage ACK plus300 seconds',
      );
      // Some upstream versions emit final-failure metrics only after the retry loop ends;
      // retain the actual counter values instead of inventing per-attempt metric evidence.
      outageDurationEvidence = {
        firstAcceptedAt: outageFirst.completedAt,
        clockBaseline: outageFirst.completedClock,
        postExpiryClock: postExpiryReceipt.clock,
        minimumOutageMs: DEFAULT_OUTAGE_MS,
        elapsedMs: Number(
          (process.hrtime.bigint() - BigInt(outageFirst.completedMonotonicNs)) /
            1_000_000n,
        ),
        early,
        late,
        afterPriorExpiry,
        telemetryLimit:
          'Complete logs-signal failure/retry decisions after outage ACK plus300 seconds, not direct attempt-start instrumentation or uninterrupted per-request/child-loop age. Source-bound max_elapsed_time=0 and raw ACK/replay reconciliation establish retention separately. Local fixture clock stability is required: ACK-relative logger timestamps use wall time, minimum outage uses monotonic time; sampled offset disagreement fails closed but unsampled clock changes are not certified. Failure counters may count only terminal failures under unlimited retry',
      };
      assert.ok(outageDurationEvidence.elapsedMs >= DEFAULT_OUTAGE_MS);
      await save('default-outage-duration.json', outageDurationEvidence);
    }
    const beforeKillMetrics = await metrics('metrics-outage.txt');
    const disk = await queueFiles('queue-files-outage.txt');
    assert.match(
      disk,
      /baseline/u,
      'Shipped persistent queue files must exist during outage',
    );
    // Write a genuine full producer request but intentionally lose its response channel.
    // Do not label this accepted or refused; physical readback reconciles any delivery.
    const ambiguousValue = event('ambiguous-response');
    const ambiguous = {
      ...ambiguousValue,
      authenticated: true,
      attemptedAt: new Date().toISOString(),
      ...(await submitWithoutAcknowledgement(
        `http://127.0.0.1:${collector.ingest}/v1/logs`,
        ambiguousValue.payload,
        team.apiKey,
      )),
      completedMonotonicNs: String(process.hrtime.bigint()),
    };
    assert.equal(
      ambiguous.fullRequestWritten,
      true,
      'Ambiguous producer must genuinely write its entire request',
    );
    attempts.push(ambiguous);
    await owned('container', names.collector); // Ownership check deliberately precedes the final ACK.
    const hardKill =
      scenario === 'default'
        ? await acknowledgeThenKill(
            () => accepted('kill-ack'),
            () => docker('kill', '--signal=KILL', names.collector),
          )
        : await (async () => {
            // A full queue cannot admit a new last-ACK probe. The default scenario owns
            // that requirement; this separate scenario kills accumulated admitted work.
            await docker('kill', '--signal=KILL', names.collector);
            return {
              mode: 'hard-kill-after-confirmed-saturation',
              immediatePostAckClaim: false,
            };
          })();
    const oldId = collector.id;
    const killed = await inspect('container', names.collector);
    assert.equal(killed.State.Running, false);
    assert.equal(killed.State.ExitCode, 137);
    await save('hard-kill.json', {
      ...hardKill,
      oldId,
      killedState: killed.State,
      storagePaused: (await inspect('container', names.ch)).State.Paused,
      beforeKillMetrics,
      ambiguousOutcome: ambiguous.outcome,
    });
    await queueFiles('queue-files-after-kill.txt');
    await docker('rm', names.collector);
    collector = await createCollector('recreated-outage');
    assert.notEqual(
      collector.id,
      oldId,
      'Proof must recreate, not just restart the container',
    );
    await queueFiles('queue-files-recreated-outage.txt');
    // Entrypoint migrations need storage. Outage startup may exit or wait, never clear retained queue.
    assertCollectorIdentityBirth(
      await inspect('container', names.collector),
      collector,
      run,
    );
    const unavailable = await send('unavailable-probe', { timeout: 1000 });
    assert.ok(
      unavailable.transportError || unavailable.status >= 500,
      'Recreation while storage is unavailable must not claim ingestion readiness',
    );
    assert.notEqual(unavailable.outcome, 'accepted');
    const outageLogs = await docker('logs', collector.id);
    assert.ok(
      outageLogs.trim(),
      'Actual outage generation must retain its startup diagnostics',
    );
    // Migration can block or fail before exec of the supervisor. Do not claim a
    // UID receipt when none exists, but reject any actual wrong startup UID.
    let outageStartup;
    try {
      outageStartup = assertSupervisorStartupUid(outageLogs, instanceId);
    } catch (error) {
      if (isTerminalProductError(error)) throw error;
    }
    const outageInfo = await inspect('container', names.collector);
    assertCollectorIdentityBirth(outageInfo, collector, run);
    await inventory('runtime-recreated-outage.json');
    await saveText('collector-recreated-outage.log', outageLogs);
    await save('recreated-outage-unavailable.json', {
      generation: { ...collector },
      state: outageInfo.State,
      startup: outageStartup ?? null,
      supervisorStartupObserved: Boolean(outageStartup),
      admissionOutcome: unavailable.outcome,
      readinessClaim: false,
    });
    // Remove before restoring the backend, so no recreated RW collector can race
    // the read-only admission-failure probe and drain the retained work first.
    await owned('container', names.collector);
    await docker('rm', '-f', names.collector);
    await owned('container', names.ch);
    await docker('unpause', names.ch);
    paused = false;
    await waitFor(
      async () => (await boundedFetch(`http://127.0.0.1:${chPort}/ping`)).ok,
      'Storage restored',
    );
    let storageFailureEvidence;
    if (scenario === 'default') {
      collector = await createCollector('readonly-storage', true);
      await inventory('runtime-readonly-storage.json');
      const readonlyInfo = await inspect('container', names.collector);
      assert.equal(
        readonlyInfo.Mounts.find(
          mount => mount.Destination === '/var/lib/clicksec/queues/gateway',
        ).RW,
        false,
      );
      let logs;
      let storageStartup;
      await waitFor(
        async () => {
          assertCollectorIdentityBirth(
            await inspect('container', names.collector),
            collector,
            run,
          );
          logs = await docker('logs', collector.id);
          storageStartup = assertSupervisorStartupUid(logs, instanceId);
          assertStorageStartupFailure(logs);
          assertCollectorIdentityBirth(
            await inspect('container', names.collector),
            collector,
            run,
          );
          return true;
        },
        'Read-only persistent queue fails startup explicitly without volatile fallback',
        60_000,
      );
      await saveText('collector-readonly-storage-failure.log', logs);
      const storageProbe = await send('storage-fault-probe', { timeout: 1000 });
      assert.notEqual(
        storageProbe.outcome,
        'accepted',
        'Persistent storage failure must not fall back to volatile ACK',
      );
      assert.ok(storageProbe.transportError || storageProbe.status >= 500);
      const storageFailureInfo = await inspect('container', names.collector);
      assertCollectorIdentityBirth(storageFailureInfo, collector, run);
      storageFailureEvidence = {
        generation: { ...collector },
        state: storageFailureInfo.State,
        startup: storageStartup,
        observedAt: new Date().toISOString(),
        fault:
          'owned queue volume mounted read-only; no file permissions or host disk changes',
        explicitStorageFailure: true,
        admissionOutcome: storageProbe.outcome,
        noVolatileFallback: true,
      };
      await save('storage-failure.json', storageFailureEvidence);
      await queueFiles('queue-files-readonly-failure.txt');
      await owned('container', names.collector);
      await docker('rm', '-f', names.collector);
    }
    collector = await createCollector('recreated-healthy');
    await applied('opamp-recreated.json');
    await inventory('runtime-recreated-healthy.json');
    await snapshot('after-queued-replay');
    if (retryAfterDrainId) {
      const retried = await accepted(retryAfterDrainId);
      await save('overflow-retry-after-drain.json', retried);
      await snapshot('after-refused-id-retry');
    }
    let repeatedRecreation;
    if (scenario === 'default') {
      // Exercise restoration of the same durable queue a second time, not only
      // an empty healthy restart. This also binds the repeated ACK/kill timing.
      await owned('container', names.ch);
      await docker('pause', names.ch);
      paused = true;
      await owned('container', names.collector);
      const secondKill = await acknowledgeThenKill(
        () => accepted('second-recreation-queued'),
        () => docker('kill', '--signal=KILL', names.collector),
      );
      const secondOldId = collector.id;
      await queueFiles('queue-files-second-kill.txt');
      await docker('rm', names.collector);
      await owned('container', names.ch);
      await docker('unpause', names.ch);
      paused = false;
      collector = await createCollector('second-recreation');
      assert.notEqual(collector.id, secondOldId);
      await applied('opamp-second-recreation.json');
      await inventory('runtime-second-recreation.json');
      await snapshot('after-second-queued-replay');
      repeatedRecreation = {
        ...secondKill,
        oldId: secondOldId,
        newId: collector.id,
      };
      await save('second-recreation.json', repeatedRecreation);
    }
    await accepted('after-recreation');
    let journeyResult;
    if (journey) {
      assert.equal(
        scenario,
        'default',
        'Integrated journey requires shipped defaults',
      );
      enterStage('integrated-user-journey');
      await owned('container', names.collector);
      // This is the disposable fixture's generated config, never a host credential.
      const effectiveConfig = await docker(
        'exec',
        names.collector,
        '/bin/sh',
        '-c',
        'cat /etc/otel/supervisor-data/effective.yaml',
      );
      await saveText('integrated-collector-effective.yaml', effectiveConfig);
      await save('integrated-collector-effective-identity.json', {
        containerId: collector.id,
        rawSha256: digest(effectiveConfig),
        redactedSha256: digest(redact(effectiveConfig)),
      });
      journeyResult = await journey({
        root,
        output,
        run,
        apiUrl,
        cookie,
        request,
        source,
        connection,
        accepted,
        send,
        prepareEvent: (id, timestamp) => event(id, '', timestamp),
        events,
        save,
        saveText,
        redact,
        waitFor,
        search: () => search(profile.accessKey),
        collector: { ...collector },
        taskEnvironment: {
          PATH: env.PATH,
          NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
          DOTENV_CONFIG_PATH: '/dev/null',
          NODE_ENV: 'test',
          MONGO_URI: mongoFixture.uri(mongoPort),
          EXPRESS_SESSION_SECRET: sessionSecret,
          USAGE_STATS_ENABLED: 'false',
          RUN_SCHEDULED_TASKS_EXTERNALLY: 'true',
          WEBHOOK_HOSTNAME_ALLOWLIST: '127.0.0.1',
        },
      });
      assert.equal(
        journeyResult?.status,
        'passed',
        'Integrated journey must pass explicitly',
      );
    }
    const accounting = await snapshot('final-search');
    await metrics('metrics-final.txt');
    await queueFiles('queue-files-final.txt');
    // A second independent physical snapshot avoids declaring success from a transient partial view.
    await new Promise(done => setTimeout(done, 6000));
    const stable = await snapshot('settled-search');
    result = {
      run,
      scenario,
      output,
      status: 'passed',
      capacityBytes:
        scenario === 'default' ? DEFAULT_CAPACITY : OVERFLOW_CAPACITY,
      queueRetryBatchOverrides:
        scenario === 'default'
          ? {}
          : {
              CLICKSEC_STANDARD_QUEUE_CAPACITY_BYTES: String(OVERFLOW_CAPACITY),
            },
      normalEntrypoint: true,
      actualApiOpampDelivery: true,
      journey: journeyResult,
      hardKill,
      outageDurationEvidence,
      storageFailureEvidence,
      repeatedRecreation,
      retryAfterDrainId,
      accounting,
      settledAccounting: stable,
      claim:
        'Raw accepted/refused/ambiguous producer reconciliation after storage outage and hard recreation; at-least-once, not exactly-once',
      limits: [
        'Local uniquely owned fixture; no production deployment',
        'Recreated ingestion unavailable until entrypoint migrations can reach storage',
        'Ambiguous network outcomes remain explicitly unresolved; no deduplicated delivery inference',
      ],
    };
  } catch (error) {
    failure = error;
    result = {
      run,
      scenario,
      output,
      status: 'failed',
      failedStage: stage,
      error: redact(error.stack ?? error.message),
    };
  } finally {
    cleaning = true;
    const cleanupErrors = [];
    const cleanup = async action => {
      try {
        await action();
      } catch (error) {
        cleanupErrors.push(redact(error.message));
      }
    };
    enterStage('diagnostic-cleanup');
    await cleanup(() => save('producer-transcript.json', attempts));
    await cleanup(() =>
      save('product-request-transcript.json', productRequests),
    );
    await cleanup(() => save('search-pacing-transcript.json', searchPacing));
    await cleanup(() =>
      save('outage-clock-observations.json', outageClockObservations),
    );
    await cleanup(() =>
      save('search-observation-transcript.json', searchObservations),
    );
    if (
      created.some(
        ([kind, name]) => kind === 'container' && name === names.mongo,
      )
    ) {
      await cleanup(async () => {
        await owned('container', names.mongo);
        await save(
          'mongo-diagnostic.json',
          mongoLogSummary(await docker('logs', names.mongo)),
        );
      });
      if (mongoEval)
        await cleanup(async () => {
          const raw = await mongoEval(mongoDiagnosticScript());
          const operations = JSON.parse(raw.trim().split('\n').at(-1));
          await save(
            'mongo-current-operations.json',
            mongoCurrentOpSummary(operations, run.replaceAll('-', '_')),
          );
        });
    }
    if (api) await cleanup(() => stop(api));
    await cleanup(() => saveText('api-diagnostic.log', apiOutput));
    if (paused)
      await cleanup(async () => {
        await owned('container', names.ch);
        await docker('unpause', names.ch);
        paused = false;
      });
    if (
      created.some(
        ([kind, name]) => kind === 'container' && name === names.collector,
      )
    )
      await cleanup(async () => {
        await owned('container', names.collector);
        await saveText(
          'collector-diagnostic.log',
          await docker('logs', names.collector),
        );
      });
    for (const [kind, name] of [...created].reverse())
      await cleanup(() =>
        removeOwnedResource(
          inspect,
          (resourceKind, resourceName) =>
            docker(
              resourceKind,
              'rm',
              ...(resourceKind === 'container' ? ['-f'] : []),
              resourceName,
            ),
          kind,
          name,
          run,
        ),
      );
    enterStage('finished');
    await cleanup(() => save('stage-transcript.json', stages));
    result ??= { run, scenario, output, status: 'failed' };
    result.cleanup = {
      status: cleanupErrors.length ? 'failed' : 'passed',
      errors: cleanupErrors,
    };
    if (cleanupErrors.length) result.status = 'failed';
    await save('result.json', result);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
  if (failure || result.status !== 'passed')
    throw new Error(
      `Standard durability proof failed; redacted evidence: ${output}; ${redact(failure?.message ?? 'cleanup failed')}`,
    );
  return result;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  runStandardDurability()
    .then(result =>
      process.stdout.write(
        JSON.stringify({
          status: result.status,
          scenario: result.scenario,
          output: result.output,
        }) + '\n',
      ),
    )
    .catch(error => {
      process.stderr.write(error.message + '\n');
      process.exitCode = 1;
    });
}
