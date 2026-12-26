#!/usr/bin/env node
// Real upstream cancellation through the supported packaged installer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { digest } from './packaged-collector-runtime.mjs';
import {
  verifyCandidateSources,
  verifyCandidateTopology,
} from '../ci/clicksec-isolated-candidate.mjs';
import {
  assertAppSourceBinding,
  createOperationOwner,
} from './packaged-installation-runtime.mjs';

assert.ok(
  process.argv[2] && process.argv[3] && process.argv[4] && process.argv[5],
  'Usage: upstream-cancellation-proof <frozen-source> <new-evidence> <sealed-bundle> <trusted-checksum-pin>',
);
const root = resolve(process.argv[2]),
  output = resolve(process.argv[3]);
await mkdir(output, { mode: 0o700 });
const manifest = JSON.parse(
  await readFile(join(root, '.clicksec-candidate-manifest.json')),
);
verifyCandidateSources(root, manifest);
verifyCandidateTopology(root, manifest.topology);
const copiedArtifact = resolve(process.argv[4]);
const bundle = JSON.parse(
  await readFile(join(copiedArtifact, 'manifest.json')),
);
const checksumBytes = await readFile(join(copiedArtifact, 'SHA256SUMS'));
const pin = digest(checksumBytes);
assert.match(process.argv[5], /^[a-f0-9]{64}$/);
assert.equal(
  pin,
  process.argv[5],
  'Bundle must match the independently approved checksum pin',
);
const installerEntry = checksumBytes
  .toString()
  .split('\n')
  .filter(line => /^[a-f0-9]{64}  single_node_install\.py$/.test(line));
assert.equal(installerEntry.length, 1);
const installerSha256 = installerEntry[0].slice(0, 64);
assert.equal(
  digest(await readFile(join(copiedArtifact, 'single_node_install.py'))),
  installerSha256,
  'Verify pinned installer bytes before invocation',
);

const packaged = JSON.parse(
  await readFile(join(copiedArtifact, 'source-manifest.json')),
);
// The baseline image is reused only after exact production input comparison.
const origin = JSON.parse(
  await readFile(join(root, '.clicksec-origin-manifest.json')),
);
assert.deepEqual(packaged.entries, origin.entries);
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
  actions = [];
let failure,
  installed = false,
  result,
  cookie,
  source,
  connection,
  team,
  ports;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const groupAlive = pid => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
};
const command = async (
  program,
  args,
  stdin,
  cwd = output,
  extraEnv = {},
  milliseconds = 300000,
  allowFailure = false,
) => {
  const record = {
    program,
    args,
    cwd,
    startedAt: new Date().toISOString(),
    commandNumber: commands.length + 1,
  };
  commands.push(record);
  let stdout = '',
    stderr = '',
    writes = Promise.resolve(),
    spawnError,
    escalation;
  const child = spawn(program, args, {
    cwd,
    env: { ...cleanEnv, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  // Subscribe before any asynchronous evidence I/O, including a failed spawn.
  const completion = new Promise(resolve => {
    child.once('error', error => {
      spawnError = error;
    });
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const capture = (bytes, stream) => {
    if (stream === 'stdout') stdout += bytes;
    else stderr += bytes;
    const snapshot = redact(stdout + stderr);
    writes = writes
      .then(() =>
        writeFile(
          join(output, `command-${record.commandNumber}.log`),
          snapshot,
          { mode: 0o600 },
        ),
      )
      .catch(error => {
        record.persistenceErrors ??= [];
        record.persistenceErrors.push(error.message);
      });
  };
  child.stdout.on('data', b => capture(b, 'stdout'));
  child.stderr.on('data', b => capture(b, 'stderr'));
  child.stdin.on('error', () => undefined);
  const signalGroup = async (signal, reason) => {
    record.signals ??= [];
    record.signals.push({ signal, reason, at: new Date().toISOString() });
    try {
      await save('commands.json', commands);
    } catch (error) {
      record.persistenceErrors ??= [];
      record.persistenceErrors.push(error.message);
      process.stderr.write(
        JSON.stringify({
          pid: child.pid,
          signal,
          reason,
          persistenceFailed: true,
        }) + '\n',
      );
    }
    if (child.pid && groupAlive(child.pid)) process.kill(-child.pid, signal);
  };
  record.pid = child.pid;
  const timeout = setTimeout(() => {
    record.timedOut = true;
    signalGroup('SIGTERM', 'owned command deadline')
      .then(() => {
        escalation = setTimeout(() => {
          signalGroup('SIGKILL', 'termination escalation').catch(e => {
            record.signalError = e.message;
          });
        }, 5000);
      })
      .catch(e => {
        record.signalError = e.message;
      });
  }, milliseconds);
  let outcome;
  try {
    record.procStat = child.pid
      ? await readFile(`/proc/${child.pid}/stat`, 'utf8').catch(() => null)
      : null;
    await save('commands.json', commands);
    child.stdin.end(stdin ?? '');
    outcome = await completion;
  } catch (error) {
    record.evidenceError = error.message;
    await signalGroup('SIGTERM', 'evidence capture failure');
    await sleep(1000);
    if (child.pid && groupAlive(child.pid))
      await signalGroup('SIGKILL', 'evidence failure cleanup');
    outcome = await completion;
  } finally {
    clearTimeout(timeout);
    clearTimeout(escalation);
  }
  record.code = outcome.code;
  record.signal = outcome.signal;
  record.completedAt = new Date().toISOString();
  // Reconcile any children that outlived the group's leader.
  if (child.pid && groupAlive(child.pid)) {
    await signalGroup('SIGTERM', 'surviving owned children');
    await sleep(1000);
    if (groupAlive(child.pid))
      await signalGroup('SIGKILL', 'surviving children escalation');
    await sleep(100);
  }
  record.processGroupGone = !child.pid || !groupAlive(child.pid);
  await save('commands.json', commands);
  await writes;
  assert.ok(
    record.processGroupGone,
    'Owned process group remains after cleanup',
  );
  if (spawnError) throw spawnError;
  if (record.evidenceError) throw new Error(record.evidenceError);
  if (record.persistenceErrors?.length)
    throw new Error('Owned command evidence persistence failed');
  if (record.timedOut)
    throw new Error(`Owned command ${record.commandNumber} timed out`);
  if (!allowFailure && outcome.code !== 0)
    throw new Error(
      `Owned command ${record.commandNumber} failed: ${outcome.code}`,
    );
  if (allowFailure) return { stdout, stderr, record };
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
assert.equal(bundle.release.revision, origin.head);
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
const queries = [];
const observerOwner = createOperationOwner();
let server,
  rejectingObservers = false;
const observe = async (kind, id) => {
  assert.match(id, /^[a-f0-9-]{36}$/);
  const ch = (await inspectOwned()).find(s => s.service === 'ch-server');
  assert.ok(ch);
  if (kind === 'terminal')
    await docker([
      'exec',
      ch.id,
      'clickhouse-client',
      '--query',
      'SYSTEM FLUSH LOGS',
    ]);
  const sql =
    kind === 'process'
      ? `SELECT query_id, elapsed, read_rows, query, Settings FROM system.processes WHERE query_id='${id}' FORMAT JSONEachRow`
      : `SELECT query_id, toString(type) AS type, toString(query_start_time_microseconds) AS query_started_at, toString(event_time_microseconds) AS event_at, query_duration_ms, read_rows, result_rows, exception_code, exception, query, Settings FROM system.query_log WHERE query_id='${id}' ORDER BY event_time_microseconds FORMAT JSONEachRow`;
  const raw = await docker([
    'exec',
    ch.id,
    'clickhouse-client',
    '--query',
    sql,
  ]);
  const record = {
    kind,
    id,
    at: new Date().toISOString(),
    rows: raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line)),
  };
  queries.push(record);
  await save('upstream-observations.json', queries);
  return record;
};
try {
  await command(
    process.execPath,
    [join(root, '.yarn/releases/yarn-4.13.0.cjs'), 'run', 'build'],
    undefined,
    join(root, 'packages/common-utils'),
    {
      NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
    },
  );
  await save('browser-common-build.json', {
    sourceHead: manifest.head,
    typesSha256: digest(
      await readFile(join(root, 'packages/common-utils/dist/types.js')),
    ),
  });
  assert.equal((await inspectOwned()).length, 0);
  await save('preinstallation.json', { project, preexistingTarget: false });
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
    'Normal installer health',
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
  await request('/me', undefined, 'GET');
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
  }, 'Supported collector enrollment');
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
  const now = Date.now();
  const payload = {
    resourceLogs: [
      {
        resource: {
          attributes: [
            {
              key: 'service.name',
              value: { stringValue: 'upstream-cancellation' },
            },
          ],
        },
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: String(BigInt(now) * 1000000n),
                severityNumber: 9,
                severityText: 'INFO',
                body: { stringValue: `upstream-cancellation-${run}` },
                attributes: [{ key: 'proof.run', value: { stringValue: run } }],
              },
            ],
          },
        ],
      },
    ],
  };
  const ingest = await fetch(`http://127.0.0.1:${ports.edge}/v1/logs`, {
    method: 'POST',
    headers: { authorization: team.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(ingest.status, 200);
  await save('ingestion.json', {
    status: ingest.status,
    body: await ingest.text(),
    payload,
  });
  await waitFor(async () => {
    const ch = (await inspectOwned()).find(s => s.service === 'ch-server');
    return (
      Number(
        await docker([
          'exec',
          ch.id,
          'clickhouse-client',
          '--query',
          `SELECT count() FROM default.otel_logs WHERE LogAttributes['proof.run']='${run}'`,
        ]),
      ) === 1
    );
  }, 'Real ingested row');
  await snapshot('installation-services.json');
  const app = (await inspectOwned()).find(s => s.service === 'app');
  const info = JSON.parse(
    await docker([
      'image',
      'inspect',
      '--format',
      '{"Id":{{json .Id}},"Config":{"Labels":{{json .Config.Labels}}}}',
      app.image,
    ]),
  );
  const sourceBinding = assertAppSourceBinding(
    info,
    manifest,
    app.image,
    origin,
  );
  sourceBinding.originManifestSHA256 = digest(
    await readFile(join(root, '.clicksec-origin-manifest.json')),
  );
  await save('image-provenance.json', {
    app: { id: app.image, labels: info.Config.Labels, sourceBinding },
  });
  await save('installation-resources.json', { run, project, baseURL });
  server = createServer(async (req, res) => {
    try {
      if (rejectingObservers) {
        res.writeHead(503);
        res.end();
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      assert.equal(url.pathname.split('/')[1], nonce);
      let value;
      if (url.pathname === `/${nonce}/session`)
        value = {
          run,
          baseURL,
          cookie,
          sourceId: source.id,
          connectionId: connection.id,
          now,
        };
      else if (url.pathname === `/${nonce}/process`)
        value = await observerOwner.run(() =>
          observe('process', url.searchParams.get('id')),
        );
      else if (url.pathname === `/${nonce}/terminal`)
        value = await observerOwner.run(() =>
          observe('terminal', url.searchParams.get('id')),
        );
      else throw new Error('Unsupported owned control');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    } catch {
      res.writeHead(500);
      res.end('{"error":"Owned fixture control failed"}');
    }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  await mkdir(join(output, 'browser'), { mode: 0o700 });
  const browserCommand = [
    join(root, 'node_modules/@playwright/test/cli.js'),
    'test',
    '--config',
    join(root, 'packages/app/playwright.release.config.ts'),
  ];
  const browser = await command(
    process.execPath,
    browserCommand,
    undefined,
    root,
    {
      NODE_OPTIONS: `--require=${join(root, '.clicksec-workspace-resolution.cjs')}`,
      CLICKSEC_RELEASE_UPSTREAM_CANCELLATION: '1',
      CLICKSEC_RELEASE_CONTROL_URL: `http://127.0.0.1:${server.address().port}/${nonce}`,
      CLICKSEC_RELEASE_BROWSER_OUTPUT: join(output, 'browser'),
      CLICKSEC_RELEASE_APP_ORIGIN_MANIFEST: join(
        root,
        '.clicksec-origin-manifest.json',
      ),
    },
    900000,
    true,
  );
  await save('browser-lifecycle.json', browser.record);
  await writeFile(
    join(output, 'browser.log'),
    redact(browser.stdout + browser.stderr),
    { mode: 0o600 },
  );
  assert.equal(browser.record.code, 0, 'Browser proof exit');
  result = JSON.parse(
    await readFile(join(output, 'browser/upstream-cancellation.json')),
  );
  assert.equal(result.status, 'passed');
} catch (error) {
  failure = { message: redact(error.message), stack: redact(error.stack) };
} finally {
  const cleanupErrors = [];
  const step = async operation => {
    try {
      return await operation();
    } catch (error) {
      cleanupErrors.push(redact(error.message));
      return null;
    }
  };
  rejectingObservers = true;
  await step(() => observerOwner.drain());
  if (server) server.closeIdleConnections();
  if (server)
    await step(
      () =>
        new Promise((done, reject) =>
          server.close(error => (error ? reject(error) : done())),
        ),
    );
  if (installed && failure)
    await step(async () => {
      const ch = (await inspectOwned()).find(s => s.service === 'ch-server');
      if (!ch) return;
      await docker([
        'exec',
        ch.id,
        'clickhouse-client',
        '--query',
        'SYSTEM FLUSH LOGS',
      ]);
      const raw = await docker([
        'exec',
        ch.id,
        'clickhouse-client',
        '--query',
        `SELECT DISTINCT query_id FROM (SELECT query_id,query FROM system.processes UNION ALL SELECT query_id,query FROM system.query_log) WHERE startsWith(query,'SELECT Timestamp,Body,') AND position(query,'upstream_delay')>0 AND position(query,'${run}')>0 FORMAT JSONEachRow`,
      ]);
      const ids = raw
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line).query_id);
      const readbacks = [];
      for (const id of ids) {
        try {
          const upstream = await observe('process', id);
          let terminal;
          await waitFor(
            async () => {
              terminal = await observe('terminal', id);
              return terminal.rows.some(r => r.type !== 'QueryStart');
            },
            'Abnormal-exit terminal readback',
            45000,
          );
          readbacks.push({
            id,
            upstream,
            terminal,
            afterBrowserExit: true,
            acceptedAsProductCancellation: false,
          });
        } catch (error) {
          readbacks.push({ id, error: redact(error.message) });
        }
      }
      await save('abnormal-upstream-readback.json', readbacks);
    });
  if (installed)
    await step(() => compose(['down', '--volumes', '--remove-orphans']));
  const remaining = {};
  for (const [kind, args] of [
    ['containers', ['ps', '-aq']],
    ['volumes', ['volume', 'ls', '-q']],
    ['networks', ['network', 'ls', '-q']],
  ]) {
    const value = await step(() =>
      docker([
        ...args,
        '--filter',
        `label=com.docker.compose.project=${project}`,
      ]),
    );
    remaining[kind] = value == null ? 'unknown' : value.trim();
    if (remaining[kind])
      cleanupErrors.push(`${kind} teardown not proven empty`);
  }
  let installerStateRemoved = false;
  if (installed)
    installerStateRemoved =
      (await step(async () => {
        await rm(target, { recursive: true, force: true });
        return true;
      })) === true;
  if (cleanupErrors.length) failure ??= { message: 'Owned cleanup failed' };
  await save('teardown.json', {
    ...remaining,
    cleanupErrors,
    credentialBearingInstallationRemoved: installerStateRemoved,
  });
  await save('commands.json', commands);
  await save('result.json', {
    status: failure ? 'failed' : 'passed',
    failure,
    cleanupErrors,
    run,
    project,
    sourceHead: manifest.head,
    packagePin: pin,
    result,
  });
}

if (failure) throw new Error(failure.message);
console.log(JSON.stringify({ status: 'passed', run, project }));
