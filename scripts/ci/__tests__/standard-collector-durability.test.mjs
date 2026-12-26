import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runInNewContext, Script } from 'node:vm';
import { z } from 'zod';
import {
  classifyResponse,
  producerEvent,
  reconcileProducer,
} from '../../clicksec/standard-collector-accounting.mjs';
import {
  OWNERSHIP_LABEL,
  DEFAULT_CAPACITY,
  OVERFLOW_CAPACITY,
  DEFAULT_OUTAGE_MS,
  EVIDENCE_ROOT,
  acknowledgeThenKill,
  assertAppliedAgent,
  assertFreshAppliedAgent,
  assertCollectorIdentityBirth,
  assertCollectorGeneration,
  assertCollectorReceipt,
  assertStandardImageCommand,
  issueSupervisorEnrollment,
  assertSupervisorStartupUid,
  assertOwned,
  assertQueueCapacity,
  assertSafeManifest,
  assertStorageStartupFailure,
  retryEvidence,
  captureDockerLogs,
  joinDockerLogStreams,
  completeClickhouseLogRetries,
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
  SEARCH_POLL_INTERVAL_MS,
  createSearchPacer,
  isTerminalProductError,
  assertCompleteRawRead,
} from '../../clicksec/standard-collector-runtime.mjs';

const run = 'standard-abcd0123';
const time = '1791504000123456789';
const names = {
  collector: 'owned-collector',
  network: 'owned-network',
  queue: 'owned-queue',
  supervisor: 'owned-supervisor',
};
const argumentsFor = (scenario, options = {}) =>
  collectorArguments({
    run,
    names,
    image: 'sha256:' + 'a'.repeat(64),
    token: 'synthetic-secret',
    instanceId: 'b'.repeat(32),
    opampUrl: 'http://172.29.0.1:49312',
    scenario,
    ...options,
  });
const row = value => ({
  event_id: value.id,
  body: value.body,
  event_ns: value.time,
  trusted_team: '',
  trusted_event: '',
  replay_command: '',
});
const attempt = (id, outcome = 'accepted') => ({
  ...producerEvent(run, id, time),
  outcome,
});

test('read-only fixture fault changes only queue mount and explicit storage failures cannot be mistaken for health', () => {
  const normal = argumentsFor('default');
  const readonly = argumentsFor('default', { queueReadOnly: true });
  assert.deepEqual(
    readonly.map(value =>
      value.replace(
        'dst=/var/lib/clicksec/queues/gateway,readonly',
        'dst=/var/lib/clicksec/queues/gateway',
      ),
    ),
    normal,
  );
  assertStorageStartupFailure(
    'file_storage/standard failed to start: read-only file system',
  );
  assert.throws(() =>
    assertStorageStartupFailure('file_storage/standard started successfully'),
  );
  assert.throws(() =>
    assertStorageStartupFailure('unknown error: read-only file system'),
  );
  assert.throws(() => assertStorageStartupFailure('exporter backend timeout'));
});

const retryRecord = (changes = {}) => ({
  level: 'info',
  ts: '2026-10-09T03:36:43.009Z',
  caller: 'internal/retry_sender.go:133',
  msg: 'Exporting failed. Will retry the request after interval.',
  'otelcol.component.id': 'clickhouse',
  'otelcol.component.kind': 'exporter',
  'otelcol.signal': 'logs',
  error: 'context deadline exceeded',
  interval: '25.47530165s',
  ...changes,
});
const retryLine = (changes = {}) => JSON.stringify(retryRecord(changes)) + '\n';

test('outage exceeds previous expiry and genuine retry evidence never invents missing metric counters', () => {
  assert.ok(DEFAULT_OUTAGE_MS > 300_000);
  const logs = retryLine() + retryLine({ 'otelcol.component.id': 'other' });
  const value = retryEvidence(
    'otelcol_exporter_send_failed_log_records{exporter="clickhouse"} 12',
    logs,
  );
  assert.equal(value.failedLogRecords, 12);
  assert.equal(value.retryLogAttempts, 1);
  assert.equal(value.failureMetricPresent, true);
  assert.deepEqual(retryEvidence('', logs), {
    failedLogRecords: 0,
    failureMetricPresent: false,
    retryLogAttempts: 1,
  });
});

test('retry parser accepts only complete framed ClickHouse logs exporter records, not metrics or fragments', () => {
  const valid = retryLine();
  const fragments = [
    valid.slice(0, -1), // Complete JSON but no record framing yet.
    valid.slice(0, 100) +
      JSON.stringify({ msg: 'Connected to the OpAMP server.' }) +
      '\n' +
      valid.slice(100),
    valid.trim() +
      JSON.stringify({ msg: 'Connected to the OpAMP server.' }) +
      '\n',
    'orphan prior-error suffix Will retry clickhouse\n',
    'Exporting failed. Will retry. exporter=clickhouse\n',
    'null\n[]\n',
  ];
  for (const change of [
    { 'otelcol.signal': 'metrics' },
    { 'otelcol.signal': 'traces' },
    { 'otelcol.signal': undefined },
    { 'otelcol.component.id': 'other' },
    { 'otelcol.component.kind': 'processor' },
    { caller: 'supervisor/supervisor.go:133' },
    { msg: 'Exporting failed' },
    { ts: 'bad-timestamp' },
    { ts: '2026-02-30T03:36:43.009Z' },
    { ts: 1791517003.009 },
    { interval: undefined },
    { interval: '0s' },
    { interval: 'not-a-duration' },
    { error: '' },
  ])
    fragments.push(retryLine(change));
  for (const logs of fragments)
    assert.equal(completeClickhouseLogRetries(logs).length, 0);
  const records = completeClickhouseLogRetries({
    stdout: 'boot\n' + valid,
    stderr: valid,
  });
  assert.deepEqual(
    records.map(({ stream, line, signal }) => ({ stream, line, signal })),
    [
      { stream: 'stdout', line: 2, signal: 'logs' },
      { stream: 'stderr', line: 1, signal: 'logs' },
    ],
  );
  assert.equal(retryEvidence('', fragments.join('')).retryLogAttempts, 0);
});

test('post-expiry gate requires the complete logs record own timestamp strictly after300 and no later than capture', () => {
  const first = '2026-10-09T03:31:30.771Z';
  const observed = '2026-10-09T03:37:00.771Z';
  for (const logs of [
    retryLine({ ts: '2026-10-09T03:35:28.799Z' }), // Actualv11 complete logs at238.028s.
    retryLine({ ts: '2026-10-09T03:36:19.905Z' }), // Even complete, this is only289.134s.
    retryLine({ ts: '2026-10-09T03:36:30.771Z' }), // Exact300s does not meet strictly after.
    retryLine({ 'otelcol.signal': 'metrics' }), // Actualv11 metrics at312.238s is not logs.
    retryLine({ ts: '2026-10-09T03:37:00.772Z' }), // Future-dated record is not observed proof.
    retryLine().slice(0, -10) +
      JSON.stringify({ msg: 'Connected to the OpAMP server.' }) +
      '\n',
  ])
    assert.throws(() => assertLogsRetryAfterExpiry(logs, first, observed));
  const receipt = assertLogsRetryAfterExpiry(
    {
      stdout: retryLine({ ts: '2026-10-09T03:36:30.772Z' }) + retryLine(),
      stderr: '',
    },
    first,
    observed,
  );
  assert.equal(receipt.records.length, 2);
  assert.equal(receipt.records[0].timestamp, '2026-10-09T03:36:30.772Z');
  assert.equal(receipt.records[0].stream, 'stdout');
  assert.equal(receipt.afterMs, 300_000);
});

test('Docker log capture preserves raw stdout/stderr framing and cannot repair cross-channel fragments', async () => {
  const raw = {
    stdout: retryLine().slice(0, 100),
    stderr: retryLine().slice(100),
  };
  let calls = 0;
  const capture = await captureDockerLogs(
    async (command, args, options) => {
      calls++;
      assert.equal(command, 'docker');
      assert.deepEqual(args, ['logs', 'owned-current-id']);
      assert.equal(options.timeout, 120_000);
      assert.equal(options.maxBuffer, 8 * 1024 * 1024);
      return raw;
    },
    ['logs', 'owned-current-id'],
    String,
  );
  assert.equal(calls, 1);
  assert.deepEqual(capture, raw);
  assert.equal(completeClickhouseLogRetries(capture).length, 0);
  assert.ok(joinDockerLogStreams(capture).includes('\n'));
  // Independent complete records on stderr remain admissible, not discarded.
  assert.equal(
    completeClickhouseLogRetries({ stdout: '', stderr: retryLine() }).length,
    1,
  );
  const newlineCapture = await captureDockerLogs(
    async () => ({ stdout: '  boot\n\n', stderr: retryLine() }),
    ['logs', 'owned-current-id'],
    String,
  );
  assert.equal(newlineCapture.stdout, '  boot\n\n');
  assert.equal(newlineCapture.stderr, retryLine());
  await assert.rejects(
    captureDockerLogs(
      async () => {
        throw new Error('secret maxBuffer failure');
      },
      ['logs', 'owned-current-id'],
      text => text.replaceAll('secret', '<redacted>'),
    ),
    error => isTerminalProductError(error) && !error.message.includes('secret'),
  );
});

test('actualv11 retained-style malformed metrics capture cannot satisfy post300 queued logs retry', () => {
  const first = '2026-10-09T03:31:30.771Z';
  const interrupted =
    retryLine({ 'otelcol.signal': 'metrics' }).slice(0, -10) +
    JSON.stringify({
      level: 'info',
      ts: 1791517015.0591605,
      logger: 'supervisor',
      msg: 'Connected to the OpAMP server.',
    });
  const oldCapture =
    '92.168.64.2:9000: i/o timeout","interval":"25.47530165s"}\n' + interrupted;
  // Demonstrates why the previous substring gate could falsely pass.
  assert.match(oldCapture, /Exporting failed.*(?:retry|Retry)/u);
  assert.match(oldCapture, /clickhouse/u);
  assert.equal(retryEvidence('', oldCapture).retryLogAttempts, 0);
  assert.throws(() =>
    assertLogsRetryAfterExpiry(oldCapture, first, '2026-10-09T03:37:00Z'),
  );
});

test('runner strict retry gate retains raw channels on failure and uses own timestamps with finite additional wait', async () => {
  const source = await readFile(
    new URL(
      '../../clicksec/standard-collector-durability-proof.mjs',
      import.meta.url,
    ),
    'utf8',
  );
  const gate = source.slice(
    source.indexOf('const retryLogs = await dockerLogs(collector.id)'),
    source.indexOf('const beforeKillMetrics'),
  );
  assert.match(gate, /assertLogsRetryAfterExpiry\(/u);
  assert.match(gate, /afterExpiryLogs = await dockerLogs\(collector.id\)/u);
  assert.doesNotMatch(gate, /'--since'/u);
  assert.match(gate, /90_000/u);
  assert.match(gate, /finally \{/u);
  assert.match(
    gate,
    /saveLogCapture\(\s*'collector-retries-after-300s.log',\s*afterExpiryLogs,?\s*\)/u,
  );
  assert.match(
    source,
    /captureDockerLogs\(execute, \['logs', \.\.\.args\], redact\)/u,
  );
  assert.match(source, /capture.stdout/u);
  assert.match(source, /capture.stderr/u);
  assert.match(gate, /postExpiryReceipt.records.length/u);
  assert.match(gate, /elapsedMs >= DEFAULT_OUTAGE_MS/u);
});

const clockSample = (elapsedNs, wallStepMs = 0) => {
  const baseMono = 900719925474099312345n;
  return {
    wallAt: new Date(
      Date.parse('2026-10-09T03:31:30.771Z') +
        Number(elapsedNs / 1_000_000n) +
        wallStepMs,
    ).toISOString(),
    beforeNs: String(baseMono + elapsedNs),
    afterNs: String(baseMono + elapsedNs + 10_000n),
  };
};

test('clock samples bracket genuine UTC milliseconds with monotonic values without asynchronous work', () => {
  const calls = [];
  const values = [100n, 200n];
  const sample = sampleProofClock({
    monotonic: () => {
      calls.push('monotonic');
      return values.shift();
    },
    wall: () => {
      calls.push('wall');
      return '2026-10-09T03:31:30.771Z';
    },
  });
  assert.deepEqual(calls, ['monotonic', 'wall', 'monotonic']);
  assert.deepEqual(sample, {
    beforeNs: '100',
    wallAt: '2026-10-09T03:31:30.771Z',
    afterNs: '200',
  });
});

test('clock monitor preserves exact BigInt common offset under ordinary millisecond quantization', () => {
  const first = clockSample(0n);
  const monitor = createOutageClockMonitor(first);
  const early = monitor.observe(clockSample(330_000_500_000n));
  const late = monitor.observe(clockSample(350_000_900_000n));
  assert.equal(late.elapsedMonotonicNs, '350000900000');
  assert.ok(BigInt(late.offsetLowerNs) < BigInt(late.offsetUpperNs));
  assert.ok(BigInt(late.offsetLowerNs) >= BigInt(early.offsetLowerNs));
  assert.ok(BigInt(late.offsetUpperNs) <= BigInt(early.offsetUpperNs));
  assert.match(
    late.semantics,
    /sampled instants.*does not certify unsampled instants/u,
  );
});

test('clock monitor terminates on forward/backward steps, reversed or missing samples, and touching-only bounds', () => {
  const first = clockSample(0n);
  for (const sample of [
    clockSample(330_000_000_000n, 1000),
    clockSample(330_000_000_000n, -1000),
    undefined,
    { ...clockSample(330_000_000_000n), wallAt: 'missing' },
    { ...clockSample(330_000_000_000n), beforeNs: undefined },
    { ...clockSample(330_000_000_000n), afterNs: '-1' },
    { ...clockSample(330_000_000_000n), afterNs: first.beforeNs },
  ])
    assert.throws(
      () => createOutageClockMonitor(first).observe(sample),
      error => isTerminalProductError(error),
    );
  assert.throws(
    () => createOutageClockMonitor(undefined),
    error => isTerminalProductError(error),
  );
  const exact = { ...first, afterNs: first.beforeNs };
  const touching = {
    ...clockSample(1_000_000n, 1),
    afterNs: clockSample(1_000_000n).beforeNs,
  };
  assert.throws(
    () => createOutageClockMonitor(exact).observe(touching),
    error => isTerminalProductError(error),
  );
  const monitor = createOutageClockMonitor(first);
  monitor.observe(clockSample(330_000_000_000n));
  assert.throws(
    () => monitor.observe(clockSample(329_000_000_000n)),
    error => isTerminalProductError(error),
  );
});

test('outage clock guard is downstream of genuine ACK classification and retains its failed observation', async () => {
  const acceptedLedger = [
    { outcome: 'accepted', completedClock: clockSample(0n) },
  ];
  assert.throws(() =>
    createOutageClockMonitor(acceptedLedger[0].completedClock).observe(
      clockSample(330_000_000_000n, 1000),
    ),
  );
  assert.equal(acceptedLedger[0].outcome, 'accepted');
  const source = await readFile(
    new URL(
      '../../clicksec/standard-collector-durability-proof.mjs',
      import.meta.url,
    ),
    'utf8',
  );
  const send = source.slice(
    source.indexOf('const send = async'),
    source.indexOf('const accepted = async'),
  );
  assert.match(send, /attempt.completedClock = sampleProofClock\(\)/u);
  assert.doesNotMatch(send, /clockMonitor|createOutageClockMonitor/u);
  assert.ok(
    send.indexOf('attempt.completedClock =') >
      send.indexOf("attempt.outcome = 'ambiguous'"),
  );
  assert.match(send, /attempts.push\(attempt\)/u);
  assert.match(source, /clockMonitor.observe\(sample\)/u);
  assert.match(source, /observation.continuity = 'failed'/u);
  assert.match(source, /outage-clock-observations.json/u);
  assert.match(source, /postExpiryReceipt.clock = clock/u);
});

test('owned cleanup handles missing resources but never mutates a foreign resource or swallows inspection errors', async () => {
  const removed = [];
  const remove = async (kind, name) => {
    removed.push([kind, name]);
  };
  await removeOwnedResource(
    async () => ({ Labels: { [OWNERSHIP_LABEL]: run } }),
    remove,
    'volume',
    'owned',
    run,
  );
  assert.deepEqual(removed, [['volume', 'owned']]);
  await removeOwnedResource(
    async () => {
      throw new Error('No such container');
    },
    remove,
    'container',
    'missing',
    run,
  );
  await assert.rejects(
    removeOwnedResource(
      async () => ({ Labels: { [OWNERSHIP_LABEL]: 'foreign' } }),
      remove,
      'container',
      'foreign',
      run,
    ),
  );
  await assert.rejects(
    removeOwnedResource(
      async () => {
        throw new Error('daemon permission denied');
      },
      remove,
      'container',
      'unknown',
      run,
    ),
  );
  assert.equal(removed.length, 1);
});

test('every Mongo and ClickHouse declared data volume has an explicit uniquely named mount and label-gated cleanup', async () => {
  const storageNames = {
    chData: `${run}-chData`,
    mongoData: `${run}-mongoData`,
    mongoConfig: `${run}-mongoConfig`,
  };
  const volumes = fixtureDataVolumes(storageNames);
  assert.deepEqual(
    volumes.map(value => value.target),
    ['/var/lib/clickhouse', '/data/db', '/data/configdb'],
  );
  assert.throws(() =>
    fixtureDataVolumes({ ...storageNames, mongoData: undefined }),
  );
  assert.throws(() =>
    fixtureDataVolumes({ ...storageNames, mongoData: storageNames.chData }),
  );
  for (const service of ['ch', 'mongo']) {
    const selected = volumes.filter(value => value.service === service);
    const config = {
      Config: {
        Volumes: Object.fromEntries(selected.map(value => [value.target, {}])),
      },
    };
    assertDeclaredVolumesCovered(config, selected);
    assert.throws(() =>
      assertDeclaredVolumesCovered(
        { Config: { Volumes: { '/undeclared-owned-target': {} } } },
        selected,
      ),
    );
    assert.deepEqual(
      fixtureVolumeArguments(selected),
      selected.flatMap(value => [
        '--mount',
        `type=volume,src=${value.name},dst=${value.target}`,
      ]),
    );
    const mounts = selected.map(value => ({
      Type: 'volume',
      Name: value.name,
      Destination: value.target,
      RW: true,
    }));
    assertFixtureMounts({ Mounts: mounts }, selected);
    assert.throws(() =>
      assertFixtureMounts(
        { Mounts: [...mounts, { Type: 'volume', Name: 'anonymous' }] },
        selected,
      ),
    );
    assert.throws(() =>
      assertFixtureMounts(
        { Mounts: mounts.map(value => ({ ...value, Name: 'anonymous' })) },
        selected,
      ),
    );
    assert.throws(() =>
      assertFixtureMounts(
        { Mounts: mounts.map(value => ({ ...value, Type: 'bind' })) },
        selected,
      ),
    );
  }
  const removed = [];
  for (const volume of [...volumes].reverse()) {
    await removeOwnedResource(
      async () => ({ Labels: { [OWNERSHIP_LABEL]: run } }),
      async (kind, name) => removed.push([kind, name]),
      'volume',
      volume.name,
      run,
    );
    await assert.rejects(
      removeOwnedResource(
        async () => ({ Labels: {} }),
        async () => {
          throw new Error('Unlabeled volumes must not reach deletion');
        },
        'volume',
        volume.name,
        run,
      ),
    );
  }
  assert.deepEqual(
    removed,
    [...volumes].reverse().map(value => ['volume', value.name]),
  );
});

test('v6 standalone Mongo failure is prevented by a supported owned replica set and mapped direct connection', () => {
  const fixture = mongoReplicaFixture(run);
  assert.deepEqual(fixture.command, [
    'mongod',
    '--replSet',
    `${run}-rs`,
    '--bind_ip_all',
    '--port',
    '27017',
  ]);
  assert.equal(
    fixture.uri(39271),
    `mongodb://127.0.0.1:39271/standard_abcd0123?replicaSet=${run}-rs&directConnection=true`,
  );
  assert.throws(() => fixture.uri(0));
  assert.throws(() => mongoReplicaFixture('unowned;script'));
  const primary = {
    ok: 1,
    setName: fixture.replicaSet,
    isWritablePrimary: true,
    logicalSessionTimeoutMinutes: 30,
  };
  assertMongoPrimary(primary, fixture.replicaSet);
  for (const change of [
    { setName: undefined },
    { setName: 'foreign-rs' },
    { isWritablePrimary: false },
    { logicalSessionTimeoutMinutes: undefined },
    { ok: 0 },
  ])
    assert.throws(() =>
      assertMongoPrimary({ ...primary, ...change }, fixture.replicaSet),
    );
  assert.throws(() =>
    assertMongoPrimary(
      {
        ok: 0,
        code: 20,
        codeName: 'IllegalOperation',
        errmsg:
          'Transaction numbers are only allowed on a replica set member or mongos',
      },
      fixture.replicaSet,
    ),
  );
  const initialized = [];
  runInNewContext(fixture.initializeScript, {
    rs: {
      initiate: value => {
        initialized.push(JSON.parse(JSON.stringify(value)));
        return { ok: 1 };
      },
    },
    print: () => {},
  });
  assert.deepEqual(initialized, [
    { _id: fixture.replicaSet, members: [{ _id: 0, host: '127.0.0.1:27017' }] },
  ]);
});

test('transaction readiness script exercises real transaction API and fails closed rather than falling back', () => {
  const fixture = mongoReplicaFixture(run);
  for (const leaked of [0, 1]) {
    const visited = [];
    const session = {
      getDatabase: name => {
        assert.equal(name, 'standard_abcd0123_transaction_probe');
        return {
          capability: {
            insertOne: () => visited.push('insert'),
            countDocuments: () => leaked,
          },
        };
      },
      startTransaction: () => visited.push('start'),
      abortTransaction: () => visited.push('abort'),
      endSession: () => visited.push('end'),
    };
    const context = {
      db: {
        getSiblingDB: () => ({
          createCollection: () => visited.push('create'),
          dropDatabase: () => visited.push('drop'),
        }),
        getMongo: () => ({ startSession: () => session }),
      },
      print: text => {
        assert.equal(JSON.parse(text).transactionSupported, true);
        visited.push('proof');
      },
    };
    if (leaked)
      assert.throws(
        () => runInNewContext(fixture.transactionScript, context),
        /leaked/,
      );
    else runInNewContext(fixture.transactionScript, context);
    assert.deepEqual(visited, [
      'create',
      'start',
      'insert',
      'abort',
      ...(leaked ? [] : ['proof']),
      'end',
      'drop',
    ]);
  }
});

test('create-volume verifies every label immediately before mounting and rejects an existing foreign volume', async () => {
  const volumeNames = [
    'queue',
    'supervisor',
    'chData',
    'mongoData',
    'mongoConfig',
  ].map(key => `${run}-${key}`);
  const visited = [];
  const create = async (kind, name, args) => {
    visited.push(`create:${name}`);
    assert.deepEqual(args, [
      'volume',
      'create',
      '--label',
      `${OWNERSHIP_LABEL}=${run}`,
      name,
    ]);
    assert.equal(kind, 'volume');
    return name;
  };
  const inspect = async (kind, name) => {
    visited.push(`inspect:${name}`);
    assert.equal(kind, 'volume');
    return { Labels: { [OWNERSHIP_LABEL]: run } };
  };
  for (const name of volumeNames)
    await createOwnedVolume(create, inspect, name, run);
  visited.push('mount-and-start');
  assert.deepEqual(visited, [
    ...volumeNames.flatMap(name => [`create:${name}`, `inspect:${name}`]),
    'mount-and-start',
  ]);
  let mounted = false;
  await assert.rejects(
    (async () => {
      await createOwnedVolume(
        async () => 'existing-volume',
        async () => ({ Labels: { [OWNERSHIP_LABEL]: 'foreign' } }),
        volumeNames[0],
        run,
      );
      mounted = true;
    })(),
    /unowned/,
  );
  assert.equal(mounted, false);
});

test('product timing preserves genuine status and timeout without recording credentials, payloads, or retrying', async () => {
  const records = [];
  const secret = 'synthetic-private-credential';
  const redact = text => String(text).replaceAll(secret, '<private>');
  const options = {
    method: 'POST',
    headers: { authorization: secret },
    body: JSON.stringify({ password: secret }),
  };
  const result = await observeProductRequest(
    async () => new Response('{"ok":true}', { status: 201 }),
    `http://user:${secret}@127.0.0.1:49201/team/enrollment-tokens?private=${secret}`,
    options,
    201,
    'enrollment',
    records,
    redact,
  );
  assert.equal(result.body.ok, true);
  assert.equal(records[0].status, 201);
  assert.equal(records[0].path, '/team/enrollment-tokens');
  assert.equal(records[0].stage, 'enrollment');
  assert.ok(
    records[0].elapsedMs >= 0 &&
      BigInt(records[0].completedMonotonicNs) >=
        BigInt(records[0].startedMonotonicNs),
  );
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  let calls = 0;
  await assert.rejects(
    observeProductRequest(
      async () => {
        calls++;
        throw timeout;
      },
      'http://127.0.0.1:49201/register/password',
      options,
      200,
      'registration',
      records,
      redact,
    ),
    error => error === timeout,
  );
  assert.equal(calls, 1);
  assert.equal(records[1].status, null);
  assert.equal(records[1].outcome, 'failed');
  assert.equal(records[1].errorName, 'TimeoutError');
  await assert.rejects(
    observeProductRequest(
      async () => new Response(secret, { status: 500 }),
      'http://127.0.0.1:49201/installation',
      {},
      200,
      'api-database-readiness',
      records,
      redact,
    ),
  );
  assert.equal(records[2].status, 500);
  assert.ok(!JSON.stringify(records).includes(secret));
  assert.ok(!JSON.stringify(records).includes('authorization'));
  assert.ok(!JSON.stringify(records).includes('"password":'));
});

test('Mongo diagnostics whitelist actual operation/log metadata and omit documents, hashes, tokens, interpolated messages', () => {
  const privateValue = 'synthetic-secret-password-hash-token';
  const records = mongoCurrentOpSummary(
    [
      {
        active: true,
        op: 'query',
        ns: 'standard_abcd0123.users',
        secs_running: 10,
        waitingForLock: true,
        commandName: 'find',
        command: { find: 'users', filter: { token: privateValue } },
        client: privateValue,
        lsid: privateValue,
      },
      {
        op: privateValue,
        ns: privateValue,
        commandName: privateValue,
        command: privateValue,
      },
    ],
    'standard_abcd0123',
  );
  assert.equal(records[0].commandName, 'find');
  assert.equal(records[0].waitingForLock, true);
  assert.equal(records[0].namespace, 'standard_abcd0123.users');
  assert.ok(!JSON.stringify(records).includes(privateValue));
  const log = mongoLogSummary(
    JSON.stringify({
      t: { $date: '2026-10-09T02:11:35.228Z' },
      s: 'I',
      c: 'COMMAND',
      id: 51803,
      msg: `Slow query ${privateValue}`,
      attr: {
        durationMillis: 10123,
        command: { insert: 'users', documents: [{ hash: privateValue }] },
        error: { message: privateValue },
        client: privateValue,
      },
    }) +
      '\n' +
      privateValue,
  );
  assert.equal(log.records[0].category, 'slow-query');
  assert.equal(log.records[0].durationMillis, 10123);
  assert.equal(log.records[0].commandName, 'insert');
  assert.equal(log.omittedUnstructuredLines, 1);
  assert.ok(!JSON.stringify(log).includes(privateValue));
  assert.ok(!JSON.stringify(log).includes('"documents":'));
  const script = mongoDiagnosticScript();
  assert.ok(
    script.includes('$currentOp') &&
      script.includes('$project') &&
      !script.includes('filter:'),
  );
  const clientScript = mongoClientDiagnosticSource(
    '/tmp/clicksec-standard-candidate-test',
    'mongodb://127.0.0.1:39271/standard_abcd0123?replicaSet=standard-abcd0123-rs&directConnection=true',
  );
  new Script(script);
  new Script(clientScript);
  assert.ok(clientScript.includes("['mongoose', 'connect-mongo']"));
  assert.ok(
    clientScript.includes("result.phase = 'connect'") &&
      clientScript.includes("result.phase = 'team-count'"),
  );
  assert.ok(
    clientScript.includes('hello.setName !== client.options.replicaSet'),
  );
  assert.ok(
    clientScript.includes('advertisedAddresses') &&
      clientScript.includes('seedAddresses'),
  );
  assert.ok(
    clientScript.includes('client.connect()') &&
      clientScript.includes('countDocuments({})'),
  );
  assert.ok(
    !clientScript.includes('error.message') &&
      !clientScript.includes('documents:'),
  );
});

test('proof maxResults is admitted by the actual product schema; original10000 request is rejected', async () => {
  const source = await readFile(
    new URL(
      '../../../packages/api/src/routers/external-api/v2/search.ts',
      import.meta.url,
    ),
    'utf8',
  );
  const chain = source.match(/maxResults:\s*(z[\s\S]*?)\.describe\(/u)?.[1];
  assert.ok(
    chain,
    'Read the actual maxResults schema without importing the executing API',
  );
  const schema = runInNewContext(`(${chain})`, { z });
  assert.equal(PRODUCT_SEARCH_MAX_RESULTS, 2000);
  assert.equal(schema.safeParse(PRODUCT_SEARCH_MAX_RESULTS).success, true);
  assert.equal(schema.safeParse(10000).success, false);
});

test('actualv8 terminal400 surfaces after one request and cannot be masked by later429 polling', async () => {
  const transcript = [];
  let requests = 0;
  let error;
  try {
    for (let i = 0; i < 10; i++) {
      try {
        await observeProductRequest(
          async () => {
            requests++;
            return new Response(
              '{"message":"Body validation failed: maxResults: Number must be less than or equal to 2000"}',
              { status: 400 },
            );
          },
          'http://127.0.0.1:49201/api/v2/search',
          { method: 'POST' },
          200,
          'before-outage',
          transcript,
          String,
        );
      } catch (e) {
        if (isTerminalProductError(e)) throw e;
      }
    }
  } catch (e) {
    error = e;
  }
  assert.equal(requests, 1);
  assert.equal(error.httpStatus, 400);
  assert.match(error.message, /maxResults/);
  assert.equal(transcript[0].status, 400);
  assert.match(transcript[0].responseBody, /2000/);
  assert.equal(isTerminalProductError({ httpStatus: 429 }), false);
  assert.equal(isTerminalProductError({ httpStatus: 401 }), true);
  assert.equal(
    isTerminalProductError(new Error('Config not APPLIED yet')),
    false,
  );
});

test('bounded search cadence stays below100/key/min, respects actual429 headers and never converts429 to rows', async () => {
  let clock = 0;
  const sleeps = [],
    transcript = [],
    starts = [];
  const pacer = createSearchPacer({
    now: () => clock,
    sleep: async ms => {
      sleeps.push(ms);
      clock += ms;
    },
    transcript,
  });
  for (let i = 0; i < 121; i++) {
    await pacer.wait(clock + 120000);
    starts.push(clock);
    pacer.observe(new Response('{}', { status: 200 }));
  }
  assert.equal(SEARCH_POLL_INTERVAL_MS, 1000);
  const windows = new Map();
  for (const start of starts)
    windows.set(
      Math.floor(start / 60000),
      (windows.get(Math.floor(start / 60000)) ?? 0) + 1,
    );
  assert.ok([...windows.values()].every(count => count < 100));
  const record = [];
  await assert.rejects(
    observeProductRequest(
      async () =>
        new Response('Too many requests, please try again later.', {
          status: 429,
          headers: {
            'Retry-After': '2',
            'RateLimit-Reset': '8',
            'RateLimit-Remaining': '0',
            'RateLimit-Limit': '100',
          },
        }),
      'http://127.0.0.1:49201/api/v2/search',
      { method: 'POST' },
      200,
      'before-outage',
      record,
      String,
      response => pacer.observe(response),
    ),
    error => error.httpStatus === 429,
  );
  assert.equal(record[0].status, 429);
  assert.match(record[0].responseBody, /Too many requests/);
  assert.equal(record[0].rateLimitHeaders['retry-after'], '2');
  await pacer.wait(clock + 120000);
  assert.equal(sleeps.at(-1), 8000);
  assert.ok(
    transcript.some(
      value =>
        value.kind === 'cooldown' &&
        value.status === 429 &&
        value.waitMs === 8000,
    ),
  );
  pacer.observe(
    new Response('limited', {
      status: 429,
      headers: { 'Retry-After': new Date(clock + 3000).toUTCString() },
    }),
  );
  await pacer.wait(clock + 120000);
  assert.equal(sleeps.at(-1), 3000);
  assert.throws(
    () => pacer.observe(new Response('limited', { status: 429 })),
    error => isTerminalProductError(error) && /two genuine/.test(error.message),
  );
});

test('rate cooldown that cannot fit the existing deadline/bound stops without sending early', async () => {
  let clock = 0,
    slept = 0;
  const transcript = [];
  const pacer = createSearchPacer({
    now: () => clock,
    sleep: async ms => {
      slept++;
      clock += ms;
    },
    transcript,
  });
  pacer.observe(new Response('limited', { status: 429 }));
  await assert.rejects(pacer.wait(59999), error =>
    isTerminalProductError(error),
  );
  assert.equal(slept, 0);
  pacer.observe(
    new Response('limited', { status: 429, headers: { 'Retry-After': '100' } }),
  );
  await assert.rejects(pacer.wait(120000), error =>
    isTerminalProductError(error),
  );
  assert.equal(slept, 0);
  assert.equal(
    transcript.filter(
      value => value.kind === 'response' && value.status === 429,
    ).length,
    2,
  );
});

test('supported raw-search bound rejects truncation and preserves physical duplicate multiplicity', () => {
  const physical = Array.from({ length: 1999 }, () => ({
    event_id: 'duplicate',
    body: 'full-body',
    event_ns: time,
  }));
  const body = { rows: 1999, data: physical };
  assert.equal(assertCompleteRawRead(body).data, physical);
  assert.equal(body.data.length, 1999);
  for (const invalid of [
    { rows: 1998, data: physical },
    { rows: 2000, data: [...physical, physical[0]] },
    { rows: 0, data: undefined },
    { error: '429 is not search rows' },
  ])
    assert.throws(() => assertCompleteRawRead(invalid));
});

test('actual shipped image command metadata admits supervisor ENTRYPOINT with absent or null CMD only', () => {
  const config = {
    Entrypoint: ['/entrypoint.sh', '/opampsupervisor'],
  };
  assertStandardImageCommand({ Config: config });
  assertStandardImageCommand({ Config: { ...config, Cmd: null } });
  for (const change of [
    { Entrypoint: ['/entrypoint.sh'], Cmd: ['/opampsupervisor'] },
    { Entrypoint: ['/entrypoint.sh', '/otelcontribcol'] },
    { Entrypoint: ['/otelcontribcol'] },
    {
      Entrypoint: [
        '/entrypoint.sh',
        '/opampsupervisor',
        '--config',
        '/proof/custom.yaml',
      ],
    },
    { Cmd: ['/opampsupervisor'] },
    { Cmd: ['--config', '/proof/custom.yaml'] },
    { Cmd: [] },
    { Cmd: '/opampsupervisor' },
    { Cmd: '' },
    { Cmd: false },
  ])
    assert.throws(() =>
      assertStandardImageCommand({ Config: { ...config, ...change } }),
    );
});

test('fresh supervisor bootstraps through supported bound enrollment issuance201, not an unenrolled team key', async () => {
  const uid = '7540944b05dcc8f9588f47915c91c1b1';
  const issued = {
    id: 'owned-token-record',
    token: 'synthetic-instance-bound-token',
    instanceUid: uid,
    role: 'gateway',
    expiresAt: '2026-10-09T03:00:00.000Z',
  };
  const calls = [];
  const result = await issueSupervisorEnrollment(async (...args) => {
    calls.push(args);
    return issued;
  }, uid);
  assert.deepEqual(calls, [
    [
      '/team/enrollment-tokens',
      { instanceUid: uid, role: 'gateway', expiresInMinutes: 60 },
      'POST',
      201,
    ],
  ]);
  const args = collectorArguments({
    run,
    names,
    image: 'sha256:' + 'a'.repeat(64),
    token: result.token,
    instanceId: uid,
    opampUrl: 'http://172.29.0.1:49312',
    scenario: 'default',
  });
  assert.ok(args.includes('OPAMP_AGENT_AUTH=synthetic-instance-bound-token'));
  assert.ok(!args.includes('OPAMP_AGENT_AUTH=synthetic-team-ingest-key'));
  for (const change of [
    { instanceUid: 'b'.repeat(32) },
    { role: 'edge' },
    { token: '' },
    { id: undefined },
  ])
    await assert.rejects(
      issueSupervisorEnrollment(async () => ({ ...issued, ...change }), uid),
    );
});

test('actual failedv5 startup shape supplies the exact enrollment UID without accepting401 as delivery', () => {
  const logs =
    'Running in supervisor mode\n' +
    '{"logger":"supervisor","msg":"Supervisor starting","id":"7540944b-05dc-c8f9-588f-47915c91c1b1"}\n' +
    '{"logger":"supervisor.opamp-client","msg":"invalid response from server: 401"}\n';
  const uid = '7540944b05dcc8f9588f47915c91c1b1';
  assert.equal(
    assertSupervisorStartupUid(logs, uid).reportedUuid,
    '7540944b-05dc-c8f9-588f-47915c91c1b1',
  );
  assert.throws(() => assertSupervisorStartupUid(logs, 'b'.repeat(32)));
  assert.throws(() =>
    assertSupervisorStartupUid('invalid response from server: 401', uid),
  );
  assert.throws(() => assertAppliedAgent({ data: [] }, uid));
});

test('runner imports safely without executing or admitting Docker fixtures', async () => {
  const module = await import(
    '../../clicksec/standard-collector-durability-proof.mjs'
  );
  assert.equal(typeof module.runStandardDurability, 'function');
  await assert.rejects(
    module.runStandardDurability({}),
    /Explicit disposable-fixture opt-in/u,
  );
});

test('default arguments use real shipped supervisor and private persistent mounts without overrides', () => {
  const args = argumentsFor('default');
  const text = args.join(' ');
  for (const forbidden of [
    'CUSTOM_OTELCOL_CONFIG_FILE',
    'OTLP_AUTH_TOKEN',
    'HYPERDX_OTEL_BATCH_',
    'CLICKSEC_STANDARD_QUEUE_CAPACITY_BYTES',
    'CLICKSEC_STANDARD_BATCH_FLUSH_TIMEOUT',
    '--entrypoint',
    '--config',
    'retry_on_failure',
    'sending_queue',
  ])
    assert.ok(!text.includes(forbidden), forbidden);
  assert.ok(text.includes('OPAMP_SERVER_URL=http://172.29.0.1:49312'));
  assert.ok(text.includes('OPAMP_AGENT_AUTH=synthetic-secret'));
  assert.ok(text.includes('CLICKSEC_AGENT_ROLE=gateway'));
  assert.ok(text.includes('HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA=false'));
  assert.ok(
    text.includes('src=owned-queue,dst=/var/lib/clicksec/queues/gateway'),
  );
  assert.ok(
    text.includes('src=owned-supervisor,dst=/etc/otel/supervisor-data'),
  );
  const publishes = args.flatMap((value, index) =>
    value === '-p' ? [args[index + 1]] : [],
  );
  assert.equal(publishes.length, 3);
  assert.ok(publishes.every(value => value.startsWith('127.0.0.1:')));
  assert.ok(!args.includes('--privileged'));
  assert.equal(args.at(-1), 'sha256:' + 'a'.repeat(64));
});

test('overflow scenario changes only one explicit supported byte-capacity environment setting', () => {
  const standard = argumentsFor('default');
  const overflow = argumentsFor('overflow');
  const copy = [...overflow];
  const index = copy.indexOf(
    `CLICKSEC_STANDARD_QUEUE_CAPACITY_BYTES=${OVERFLOW_CAPACITY}`,
  );
  assert.ok(index > 0);
  copy.splice(index - 1, 2);
  assert.deepEqual(copy, standard);
  assert.equal(DEFAULT_CAPACITY, 1073741824);
  assert.equal(OVERFLOW_CAPACITY, 65536);
  assert.throws(() => argumentsFor('custom'));
});

test('ownership checks require the exact run on every resource type', () => {
  assertOwned({ Config: { Labels: { [OWNERSHIP_LABEL]: run } } }, run);
  assertOwned({ Labels: { [OWNERSHIP_LABEL]: run } }, run);
  for (const info of [
    {},
    { Labels: { [OWNERSHIP_LABEL]: 'other-run' } },
    { Config: { Labels: {} } },
  ])
    assert.throws(() => assertOwned(info, run), /unowned/u);
});

test('evidence confinement and manifest guards reject denied secret paths before verifier reads', () => {
  assert.equal(evidenceDirectory(undefined, run), `${EVIDENCE_ROOT}/${run}`);
  for (const path of [
    '/repos/example',
    '/home/someone/private',
    `${EVIDENCE_ROOT}/../elsewhere`,
  ])
    assert.throws(() => evidenceDirectory(path, run));
  assert.throws(() => evidenceDirectory(undefined, '../escape'));
  assertSafeManifest({
    entries: [{ path: 'docker/otel-collector/config.yaml' }],
  });
  for (const path of [
    '.env',
    'nested/.env',
    'packages/api/.env.test',
    'independent-acceptance.json',
  ])
    assert.throws(() => assertSafeManifest({ entries: [{ path }] }));
});

test('inventory proof requires actual acknowledged offered hash plus current child health', () => {
  const agent = {
    instanceUid: 'a'.repeat(32),
    role: 'gateway',
    remoteConfigStatus: { status: 'APPLIED' },
    offeredHash: 'c'.repeat(64),
    reportedHash: 'c'.repeat(64),
    healthProof: 'current',
  };
  assert.deepEqual(
    assertAppliedAgent({ data: [agent] }, agent.instanceUid),
    agent,
  );
  for (const change of [
    { remoteConfigStatus: { status: 'APPLYING' } },
    { remoteConfigStatus: { status: 'UNSET' } },
    { reportedHash: 'other' },
    { healthProof: 'missing' },
    { role: 'edge' },
    { offeredHash: undefined },
  ])
    assert.throws(() =>
      assertAppliedAgent(
        { data: [{ ...agent, ...change }] },
        agent.instanceUid,
      ),
    );
});

const receiptFixture = () => {
  const instanceId = 'd0d6254ef0b267b037c025f9205d8e07';
  const generation = {
    name: 'second-recreation',
    id: 'a'.repeat(64),
    startedAt: '2026-10-09T02:56:35.000000001Z',
  };
  const info = {
    Id: generation.id,
    Config: { Labels: { [OWNERSHIP_LABEL]: run } },
    State: {
      Running: true,
      Paused: false,
      Restarting: false,
      StartedAt: generation.startedAt,
    },
  };
  const agent = {
    instanceUid: instanceId,
    role: 'gateway',
    remoteConfigStatus: { status: 'APPLIED' },
    offeredHash: 'c'.repeat(64),
    reportedHash: 'c'.repeat(64),
    freshness: 'fresh',
    healthProof: 'current',
    sequenceNum: 0,
    lastSeen: '2026-10-09T02:57:06.001Z',
    health: { healthy: true, reportedAt: '2026-10-09T02:57:06.000Z' },
  };
  return {
    info,
    generation,
    run,
    instanceId,
    body: { data: [agent] },
    childHealthy: true,
    logs: JSON.stringify({
      msg: 'Supervisor starting',
      id: 'd0d6254e-f0b2-67b0-37c0-25f9205d8e07',
    }),
  };
};

test('actualv9 cached receipt is rejected until this new generation has startup, fresh health, and live child', () => {
  const proof = receiptFixture();
  const agent = proof.body.data[0];
  const old = {
    ...agent,
    lastSeen: '2026-10-09T02:56:32.274Z',
    health: { healthy: true, reportedAt: '2026-10-09T02:56:32.274Z' },
  };
  assert.equal(assertAppliedAgent({ data: [old] }, proof.instanceId), old);
  assert.throws(
    () => assertCollectorReceipt({ ...proof, body: { data: [old] }, logs: '' }),
    /startup log/u,
  );
  assert.throws(
    () => assertCollectorReceipt({ ...proof, body: { data: [old] } }),
    /after this container birth/u,
  );
  assert.throws(
    () => assertCollectorReceipt({ ...proof, childHealthy: false }),
    /healthy Collector child/u,
  );
  const receipt = assertCollectorReceipt(proof);
  assert.equal(receipt.agent, agent);
  assert.equal(receipt.generation.id, proof.info.Id);
  // sequenceNum can reset on recreation; offer time need not change for retained config.
  assert.equal(receipt.agent.sequenceNum, 0);
});

test('fresh contact does not refresh old health or bypass same-report current hash binding', () => {
  const proof = receiptFixture();
  const agent = proof.body.data[0];
  for (const change of [
    { health: { healthy: true, reportedAt: '2026-10-09T02:56:32.274Z' } },
    { healthProof: 'unbound' },
    { health: { healthy: false, reportedAt: agent.health.reportedAt } },
    { reportedHash: 'different' },
    { lastSeen: '2026-10-09T02:57:05.999Z' },
    { freshness: 'stale' },
    { health: { healthy: true, reportedAt: 'not-a-date' } },
  ])
    assert.throws(() =>
      assertFreshAppliedAgent(
        { data: [{ ...agent, ...change }] },
        proof.instanceId,
        proof.generation,
      ),
    );
});

test('fresh receipt respects exact nanosecond Docker birth and strictly post-start timestamps', () => {
  const proof = receiptFixture();
  const agent = proof.body.data[0];
  for (const at of ['2026-10-09T02:56:35.000Z', proof.generation.startedAt]) {
    assert.throws(() =>
      assertFreshAppliedAgent(
        {
          data: [
            {
              ...agent,
              lastSeen: at,
              health: { healthy: true, reportedAt: at },
            },
          ],
        },
        proof.instanceId,
        proof.generation,
      ),
    );
  }
  const at = '2026-10-09T02:56:35.000000002Z';
  assertFreshAppliedAgent(
    {
      data: [
        { ...agent, lastSeen: at, health: { healthy: true, reportedAt: at } },
      ],
    },
    proof.instanceId,
    proof.generation,
  );
});

test('owned running container ID and exact StartedAt cannot change inside a readiness generation', () => {
  const proof = receiptFixture();
  assertCollectorGeneration(proof.info, proof.generation, run);
  for (const change of [
    { Id: 'b'.repeat(64) },
    { Config: { Labels: { [OWNERSHIP_LABEL]: 'foreign' } } },
    { State: { ...proof.info.State, StartedAt: '2026-10-09T02:56:36.000Z' } },
    { State: { ...proof.info.State, Running: false } },
    { State: { ...proof.info.State, Paused: true } },
    { State: { ...proof.info.State, Restarting: true } },
  ]) {
    assert.throws(
      () =>
        assertCollectorGeneration(
          { ...proof.info, ...change },
          proof.generation,
          run,
        ),
      error => isTerminalProductError(error),
    );
  }
});

test('exited negative generations retain identity evidence but cannot certify a positive receipt', () => {
  const proof = receiptFixture();
  const exited = {
    ...proof.info,
    State: {
      ...proof.info.State,
      Running: false,
      Status: 'exited',
      ExitCode: 1,
    },
  };
  for (const name of ['recreated-outage', 'readonly-storage']) {
    const generation = { ...proof.generation, name };
    assert.equal(
      assertCollectorIdentityBirth(exited, generation, run),
      generation,
    );
    assert.throws(
      () => assertCollectorGeneration(exited, generation, run),
      error => isTerminalProductError(error),
    );
    assert.throws(
      () => assertCollectorReceipt({ ...proof, info: exited, generation }),
      error => isTerminalProductError(error),
    );
  }
  // Observing exit does not replace the read-only phase's actual UID and storage-error gates.
  assertSupervisorStartupUid(proof.logs, proof.instanceId);
  assertStorageStartupFailure(
    'file_storage/standard failed to start: read-only file system',
  );
  assert.throws(() =>
    assertStorageStartupFailure('entrypoint migration connection refused'),
  );
  assert.throws(() => assertSupervisorStartupUid('', proof.instanceId));
});

test('identity-only negative guard still terminates on foreign ownership, changed ID, or changed nanosecond birth', () => {
  const proof = receiptFixture();
  const exited = {
    ...proof.info,
    State: { ...proof.info.State, Running: false },
  };
  for (const info of [
    { ...exited, Id: 'b'.repeat(64) },
    { ...exited, Config: { Labels: { [OWNERSHIP_LABEL]: 'foreign' } } },
    {
      ...exited,
      State: { ...exited.State, StartedAt: '2026-10-09T02:56:35.000000002Z' },
    },
    { ...exited, State: { ...exited.State, StartedAt: undefined } },
  ]) {
    assert.throws(
      () => assertCollectorIdentityBirth(info, proof.generation, run),
      error => isTerminalProductError(error),
    );
    assert.throws(
      () => assertCollectorGeneration(info, proof.generation, run),
      error => isTerminalProductError(error),
    );
  }
});

test('missing new startup log is retryable, but wrong or malformed actual startup UID is terminal', () => {
  const proof = receiptFixture();
  assert.throws(
    () =>
      assertSupervisorStartupUid(
        'Running in supervisor mode',
        proof.instanceId,
      ),
    error => !isTerminalProductError(error),
  );
  for (const id of [
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'invalid',
    undefined,
  ]) {
    assert.throws(
      () =>
        assertSupervisorStartupUid(
          JSON.stringify({ msg: 'Supervisor starting', id }),
          proof.instanceId,
        ),
      error => isTerminalProductError(error),
    );
  }
  assertSupervisorStartupUid(proof.logs, proof.instanceId);
});

test('runner gates every generation together and binds read-only startup failure to its own container', async () => {
  const source = await readFile(
    new URL(
      '../../clicksec/standard-collector-durability-proof.mjs',
      import.meta.url,
    ),
    'utf8',
  );
  for (const name of [
    'initial',
    'recreated-outage',
    'readonly-storage',
    'recreated-healthy',
    'second-recreation',
  ])
    assert.ok(source.includes(`createCollector('${name}'`));
  assert.match(source, /docker\('logs', generation.id\)/u);
  assert.match(source, /assertCollectorReceipt\(\{/u);
  assert.match(source, /startedAt: info.State\?\.StartedAt/u);
  assert.match(source, /docker\('logs', collector.id\)/u);
  assert.match(
    source,
    /storageStartup = assertSupervisorStartupUid\(logs, instanceId\)/u,
  );
  assert.match(source, /generation: \{ \.\.\.collector \}/u);
  assert.match(source, /if \(isTerminalProductError\(error\)\) throw error/u);
  assert.match(source, /timeout = 120_000/u);
  assert.match(source, /AbortSignal.timeout\(10_000\)/u);
  const create = source.slice(
    source.indexOf('const createCollector ='),
    source.indexOf("enterStage('collector-start')"),
  );
  assert.match(
    create,
    /\['recreated-outage', 'readonly-storage'\]\.includes\(generationName\)/u,
  );
  assert.match(
    create,
    /assertCollectorIdentityBirth\(info, generation, run\)/u,
  );
  assert.match(
    create,
    /else assertCollectorGeneration\(info, generation, run\)/u,
  );
  const negative = source.slice(
    source.indexOf("collector = await createCollector('readonly-storage'"),
    source.indexOf("collector = await createCollector('recreated-healthy'"),
  );
  assert.doesNotMatch(negative, /assertCollectorGeneration\(/u);
  assert.match(negative, /assertCollectorIdentityBirth\(/u);
  assert.match(negative, /assertStorageStartupFailure\(logs\)/u);
  assert.match(
    negative,
    /assert\.notEqual\(\s*storageProbe.outcome,\s*'accepted'/u,
  );
  assert.match(
    negative,
    /storageProbe.transportError \|\| storageProbe.status >= 500/u,
  );
  const positive = source.slice(
    source.indexOf('const applied ='),
    source.indexOf("await applied('opamp-initial.json')"),
  );
  assert.match(
    positive,
    /assertCollectorGeneration\(before, generation, run\)/u,
  );
  assert.match(positive, /assertCollectorReceipt\(\{/u);
});

test('queue metrics independently prove default/overridden exporter byte capacity', () => {
  const metrics = capacity =>
    `otelcol_exporter_queue_capacity{exporter="clickhouse",data_type="logs"} ${capacity}\notelcol_exporter_queue_size{exporter="clickhouse",data_type="logs"} 127\n`;
  assert.equal(
    assertQueueCapacity(metrics(DEFAULT_CAPACITY), 'default').length,
    2,
  );
  assert.equal(
    assertQueueCapacity(metrics(OVERFLOW_CAPACITY), 'overflow').length,
    2,
  );
  assert.throws(() =>
    assertQueueCapacity(metrics(OVERFLOW_CAPACITY), 'default'),
  );
  assert.throws(() =>
    assertQueueCapacity(
      'otelcol_exporter_queue_capacity{exporter="other"} 67108864',
      'default',
    ),
  );
});

test('ACK-to-kill has no intermediate polling and never kills after an ambiguous outcome', async () => {
  const visited = [];
  const result = await acknowledgeThenKill(
    async () => {
      visited.push('ACK');
      return {
        id: 'kill-ack',
        outcome: 'accepted',
        completedMonotonicNs: String(process.hrtime.bigint()),
      };
    },
    async () => {
      visited.push('SIGKILL');
    },
  );
  assert.deepEqual(visited, ['ACK', 'SIGKILL']);
  assert.ok(BigInt(result.ackToKillRequestNs) >= 0n);
  let killed = false;
  await assert.rejects(
    acknowledgeThenKill(
      async () => ({ outcome: 'ambiguous' }),
      async () => {
        killed = true;
      },
    ),
  );
  assert.equal(killed, false);
});

test('producer preserves full body, nanoseconds and payload identity, including overflow padding', () => {
  const value = producerEvent(run, 'payload', time, 'x'.repeat(120_000));
  const record = value.payload.resourceLogs[0].scopeLogs[0].logRecords[0];
  assert.equal(record.body.stringValue, value.body);
  assert.equal(record.timeUnixNano, time);
  assert.equal(value.payloadSha256.length, 64);
  assert.equal(
    value.payloadSha256,
    producerEvent(run, 'payload', time, 'x'.repeat(120_000)).payloadSha256,
  );
  assert.throws(() => producerEvent('untrusted;sql', 'payload', time));
});

test('OTLP acknowledgement classification fails closed on malformed or ambiguous responses', () => {
  for (const count of [0, '0'])
    assert.equal(
      classifyResponse(
        200,
        JSON.stringify({ partialSuccess: { rejectedLogRecords: count } }),
      ),
      'accepted',
    );
  assert.equal(classifyResponse(200, '{}'), 'accepted');
  for (const count of [1, '1'])
    assert.equal(
      classifyResponse(
        200,
        JSON.stringify({ partialSuccess: { rejectedLogRecords: count } }),
      ),
      'refused-admission',
    );
  for (const text of [
    'null',
    '[]',
    'false',
    'not-json',
    '{"partialSuccess":false}',
    '{"partialSuccess":null}',
    '{"partialSuccess":{"rejectedLogRecords":"invalid"}}',
  ])
    assert.equal(classifyResponse(200, text), 'ambiguous');
  assert.equal(classifyResponse(401, 'unauthorized'), 'refused-auth');
  assert.equal(classifyResponse(403, 'forbidden'), 'refused-auth');
  assert.equal(
    classifyResponse(503, '{"message":"sending queue is full"}'),
    'refused-admission',
  );
  assert.equal(
    classifyResponse(500, '{"message":"unexplained upstream failure"}'),
    'ambiguous',
  );
  assert.equal(classifyResponse(503, 'upstream disappeared'), 'ambiguous');
});

test('raw accounting proves accepted multiplicity, preserves duplicate rows and exposes surplus', () => {
  const a = attempt('duplicate');
  const rows = [row(a), row(a), row(a)];
  const result = reconcileProducer(rows, [a, a]);
  assert.equal(result.physicalRows, 3);
  assert.equal(result.events.duplicate.accepted, 2);
  assert.equal(result.events.duplicate.surplusRows, 1);
  assert.match(result.semantics, /no deduplication/u);
  assert.throws(() => reconcileProducer([row(a)], [a, a]), /missing/u);
});

test('ambiguous genuine producer admission may appear or not; refused-only events cannot', () => {
  const accepted = attempt('accepted');
  const ambiguous = attempt('ambiguous', 'ambiguous');
  const refused = attempt('refused', 'refused-auth');
  const admission = attempt('admission', 'refused-admission');
  const attempts = [accepted, ambiguous, refused, admission];
  for (const rows of [[row(accepted)], [row(accepted), row(ambiguous)]]) {
    const value = reconcileProducer(rows, attempts);
    assert.equal(value.events.ambiguous.ambiguousAdmissionUnresolved, true);
    assert.equal(value.events.refused.physicalRows, 0);
  }
  for (const bad of [row(refused), row(admission)])
    assert.throws(
      () => reconcileProducer([row(accepted), bad], attempts),
      /Refused producer/u,
    );
});

test('accounting detects body/time loss, forged identity, unknown IDs and changed repeats', () => {
  const a = attempt('event');
  for (const change of [
    { body: 'truncated' },
    { event_ns: '1791504000123456000' },
    { trusted_team: 'forged' },
    { trusted_event: 'forged' },
    { replay_command: 'forged' },
    { event_id: 'unknown' },
  ])
    assert.throws(() => reconcileProducer([{ ...row(a), ...change }], [a]));
  assert.throws(() =>
    reconcileProducer([row(a)], [a, { ...a, body: 'different' }]),
  );
  assert.throws(() => reconcileProducer([row(a)], [a, { ...a, time: '123' }]));
});

test('deliberately lost transport channel is recorded as ambiguous, not fabricated refused', async () => {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const result = await submitWithoutAcknowledgement(
      `http://127.0.0.1:${server.address().port}/v1/logs`,
      producerEvent(run, 'ambiguous', time).payload,
      'synthetic-token',
    );
    assert.equal(result.outcome, 'ambiguous');
    assert.equal(result.fullRequestWritten, true);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('runner includes dotenv denial, actual product search and no production fixture operation', async () => {
  const source = await readFile(
    new URL(
      '../../clicksec/standard-collector-durability-proof.mjs',
      import.meta.url,
    ),
    'utf8',
  );
  assert.ok(source.includes("DOTENV_CONFIG_PATH: '/dev/null'"));
  assert.ok(source.includes('cwd: output'));
  assert.ok(source.includes('MONGO_URI: mongoFixture.uri(mongoPort)'));
  assert.ok(source.includes('AbortSignal.timeout(10_000)'));
  assert.ok(source.includes('maxResults: PRODUCT_SEARCH_MAX_RESULTS'));
  assert.ok(source.includes('if (isTerminalProductError(error)) throw error;'));
  assert.ok(
    source.includes('search-pacing-transcript.json') &&
      source.includes('search-observation-transcript.json'),
  );
  assert.ok(
    source.includes('assertCompleteRawRead(body, searchBody.maxResults)'),
  );
  const installation = source.indexOf(
    'await requestJson(`${apiUrl}/installation`)',
  );
  const registration = source.indexOf(
    'await requestJson(`${apiUrl}/register/password`',
  );
  assert.ok(installation >= 0 && registration > installation);
  assert.equal(
    source.match(/await requestJson\(`\$\{apiUrl\}\/register\/password`/gu)
      ?.length,
    1,
  );
  assert.ok(
    source.includes('product-request-transcript.json') &&
      source.includes('stage-transcript.json'),
  );
  assert.ok(
    source.includes('mongo-current-operations.json') &&
      source.includes('mongo-diagnostic.json'),
  );
  assert.match(
    source,
    /if\s*\(\s*created\.some\(\s*\(\[kind, name\]\)\s*=>\s*kind === 'container' && name === names\.collector/u,
  );
  assert.ok(
    source.indexOf('await createOwnedVolume(') <
      source.indexOf('for (const [name, args] of ['),
  );
  const readiness = source.indexOf(
    'await mongoEval(mongoFixture.transactionScript)',
  );
  assert.ok(readiness >= 0 && readiness < source.indexOf('api = spawn('));
  assert.ok(source.includes("name.replace('.json', '-last-inventory.json')"));
  assert.ok(source.includes('dataVolumes.map(value => value.name)'));
  assert.ok(source.includes('fixture-${service}-mounts.json'));
  assert.match(source, /assertDeclaredVolumesCovered\(\s*mongoInfo,/u);
  assert.ok(!source.includes("'prune'") && !source.includes("['-f', '-v']"));
  assert.ok(source.includes('/api/v2/search'));
  assert.ok(source.includes("docker('pause', names.ch)"));
  assert.ok(
    source.includes("docker('kill', '--signal=KILL', names.collector)"),
  );
  assert.ok(
    !/INSERT INTO|TRUNCATE TABLE|docker compose|\.env'\s*,\s*'utf8'/u.test(
      source,
    ),
  );
});
