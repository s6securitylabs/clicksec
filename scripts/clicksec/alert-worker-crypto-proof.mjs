#!/usr/bin/env node
// Runs the real check-alerts worker against encrypted connection passwords.
//
// Usage: node scripts/clicksec/alert-worker-crypto-proof.mjs <app-image> <new-output-folder>
//
// Everything is real and local: the packaged app image with its own age
// binary, MongoDB, and a ClickHouse where the users have passwords. For each
// scenario one process creates the keystore and the connections with the app's
// own code and exits. The worker then starts cold in another container.
//
// The credentials are random and only live as long as the containers. Nothing
// is published to the host, and the network has no way out. Containers use at
// most 1.5 GB between them, and this script removes everything it creates.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [image, outputArgument] = process.argv.slice(2);
assert.ok(
  image && outputArgument,
  'Usage: alert-worker-crypto-proof.mjs <app-image> <new-output-folder>',
);
const output = resolve(outputArgument);
await mkdir(output);

const CLICKHOUSE_IMAGE = 'clickhouse/clickhouse-server:26.5-alpine';
const MONGO_IMAGE = 'mongo:5.0.32-focal';
const KEYSTORE = '/var/lib/clicksec/keystore';
const BUILD = '/app/packages/api/build';
const ROWS_PER_MINUTE = 12;
const prefix = `${process.env.CLICKSEC_PROOF_NAME ?? 'alert-crypto'}-${randomBytes(3).toString('hex')}`;
const network = `${prefix}-net`;
const mongo = `${prefix}-mongo`;
const clickhouse = `${prefix}-ch`;
const seedScript = fileURLToPath(
  new URL('./fixtures/alert-worker-crypto-seed.cjs', import.meta.url),
);

const run = promisify(execFile);
const containers = new Set();
const volumes = new Set();
const secrets = new Set();
const checks = [];
const secret = () => {
  const value = `made-up-${randomBytes(12).toString('hex')}`;
  secrets.add(value);
  return value;
};
const redact = text =>
  [...secrets].reduce((all, value) => all.replaceAll(value, '<secret>'), text);
const save = (name, value) =>
  writeFile(
    join(output, name),
    redact(typeof value === 'string' ? value : JSON.stringify(value, null, 2)) +
      '\n',
  );
const check = (name, assertion) => {
  try {
    assertion();
    checks.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error: redact(String(error.message)) });
    console.log(`FAIL ${name}\n     ${redact(String(error.message))}`);
  }
};
const sleep = ms => new Promise(done => setTimeout(done, ms));

const docker = async args => {
  const { stdout, stderr } = await run('docker', args, {
    maxBuffer: 64 * 1024 * 1024,
  });
  return { stdout, stderr };
};
const dockerWithInput = (args, input) =>
  new Promise((done, reject) => {
    const child = spawn('docker', args);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', bytes => (stdout += bytes));
    child.stderr.on('data', bytes => (stderr += bytes));
    child.once('error', reject);
    child.once('close', code =>
      code === 0
        ? done(stdout)
        : reject(
            new Error(
              redact(`docker ${args[0]} exited ${code}\n${stdout}${stderr}`),
            ),
          ),
    );
    child.stdin.end(input);
  });
const poll = async (what, attempt, seconds) => {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await attempt().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(500);
  }
};
const sql = query =>
  dockerWithInput(
    [
      'exec',
      '-i',
      clickhouse,
      'sh',
      '-c',
      'clickhouse-client --user admin --password "$CLICKHOUSE_PASSWORD" --multiquery',
    ],
    query,
  );
const rows = async query =>
  (await sql(`${query} FORMAT JSONEachRow`))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));

const newVolume = async name => {
  const volume = `${prefix}-${name}`;
  await docker(['volume', 'create', volume]);
  volumes.add(volume);
  return volume;
};

const removeContainer = async name => {
  await docker(['rm', '-f', '-v', name]);
  containers.delete(name);
};

/** Names, modes, owners, sizes, times and hashes of everything in a keystore. */
const keystoreSnapshot = async volume => {
  const script = `
    const fs = require('fs'), path = require('path'), crypto = require('crypto');
    const root = '/keystore';
    console.log(JSON.stringify(['.', ...fs.readdirSync(root, { recursive: true }).sort()].map(name => {
      const file = path.join(root, name);
      const s = fs.lstatSync(file, { bigint: true });
      return {
        name, mode: (s.mode & 0o7777n).toString(8), owner: s.uid + ':' + s.gid,
        size: String(s.size), modifiedNs: String(s.mtimeNs), changedNs: String(s.ctimeNs),
        ...(s.isFile() && { sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }),
      };
    })));`;
  const name = `${prefix}-snapshot`;
  const { stdout } = await docker([
    ...['run', '--rm', '--name', name, '--memory', '128m', '-u', '0'],
    ...['--network', 'none', '-v', `${volume}:/keystore:ro`],
    ...['--entrypoint', 'node', image, '-e', script],
  ]);
  return JSON.parse(stdout);
};

const appContainer = (name, scenario, volume, extra) => {
  containers.add(name);
  return [
    ...['run', '--name', name, '--network', network, '--memory', '384m'],
    ...['--memory-swap', '384m', '-v', `${volume}:${KEYSTORE}`],
    ...['-e', `MONGO_URI=mongodb://${mongo}:27017/${scenario}?replicaSet=rs0`],
    ...['-e', 'HYPERDX_LOG_LEVEL=debug', '-e', 'USAGE_STATS_ENABLED=false'],
    ...['-e', 'FRONTEND_URL=http://app.invalid'],
    ...extra,
  ];
};

/** Creates users, keystore, connections and alerts, then exits. */
const seed = async (scenario, volume, kinds) => {
  const connections = Object.fromEntries(
    kinds.map(kind => [
      kind,
      {
        username: `${scenario}_${kind}`,
        password: kind === 'blank' ? '' : secret(),
      },
    ]),
  );
  await sql(
    Object.values(connections)
      .map(
        ({ username, password }) =>
          `CREATE USER ${username} IDENTIFIED ${
            password
              ? `WITH sha256_password BY '${password}'`
              : 'WITH no_password'
          }; GRANT SELECT ON proof.* TO ${username};`,
      )
      .join('\n'),
  );
  const name = `${prefix}-seed-${scenario}`;
  const stdout = await dockerWithInput(
    appContainer(name, scenario, volume, [
      ...['-i', '-v', `${seedScript}:/seed.cjs:ro`, '--entrypoint', 'node'],
      ...[image, '/seed.cjs', BUILD],
    ]),
    JSON.stringify({ host: `http://${clickhouse}:8123`, connections }),
  );
  await removeContainer(name);
  const line = stdout.split('\n').find(text => text.startsWith('SEED '));
  assert.ok(line, 'The seed process printed no result');
  return { connections, ...JSON.parse(line.slice('SEED '.length)) };
};

/**
 * Starts the packaged worker command. With `cron` it runs its own schedule and
 * we stop it after the first tick. Otherwise it runs once and exits.
 */
const work = async (
  scenario,
  volume,
  { cron = false, extra = [], log = scenario } = {},
) => {
  const name = `${prefix}-worker-${scenario}`;
  await docker(
    appContainer(name, scenario, volume, [
      ...['-d', '-e', `RUN_SCHEDULED_TASKS_EXTERNALLY=${!cron}`, ...extra],
      ...['--entrypoint', './packages/api/bin/hyperdx', image],
      ...['task', 'check-alerts'],
    ]),
  );
  const logs = async () => {
    const { stdout, stderr } = await docker(['logs', name]);
    return stdout + stderr;
  };
  try {
    await poll(
      'the worker to finish a run',
      async () => {
        const text = await logs();
        const done = /check-alerts finished in/.test(text);
        if (cron) return done;
        const { stdout } = await docker([
          ...['inspect', '-f', '{{.State.Status}}', name],
        ]);
        return stdout.trim() === 'exited';
      },
      90,
    );
  } finally {
    const text = await logs();
    await save(`${log}-worker.log`, text);
    checks.push({
      name: `${log}: the worker log contains no password`,
      ok: ![...secrets].some(value => text.includes(value)),
    });
    await docker(['stop', '-t', '10', name]);
    await removeContainer(name);
  }
  const text = await readFile(join(output, `${log}-worker.log`), 'utf8');
  return text
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line));
};

/** What MongoDB and ClickHouse say happened, whatever the worker logged. */
const outcome = async (scenario, seeded, file = scenario) => {
  await sql('SYSTEM FLUSH LOGS');
  const queries = await rows(`
    SELECT user, type, count() AS queries, 
      countIf(query_kind = 'Select' AND has(tables, 'proof.logs')) AS logReads,
      anyIf(query, query_kind = 'Select' AND has(tables, 'proof.logs')) AS logRead
    FROM system.query_log
    WHERE startsWith(user, '${scenario}_') AND type != 'QueryStart'
    GROUP BY user, type ORDER BY user, type`);
  const { stdout } = await docker([
    ...['exec', mongo, 'mongosh', '--quiet', scenario, '--eval'],
    'EJSON.stringify(db.alerthistories.find().toArray())',
  ]);
  const histories = JSON.parse(stdout);
  const result = Object.fromEntries(
    Object.entries(seeded.connections).map(([kind, { username }]) => [
      kind,
      {
        connectionId: seeded.ids[kind].connection,
        histories: histories
          .filter(row => row.alert.$oid === seeded.ids[kind].alert)
          .map(({ state, counts, lastValues, createdAt }) => ({
            ...{ state, counts, lastValues, createdAt },
          })),
        queries: queries.filter(row => row.user === username),
      },
    ]),
  );
  await save(`${file}-outcome.json`, result);
  return result;
};

const assertEvaluated = result => {
  assert.equal(result.histories.length, 1, 'expected one saved history');
  assert.equal(result.histories[0].state, 'OK');
  assert.deepEqual(
    result.histories[0].lastValues.map(value => value.count),
    [ROWS_PER_MINUTE],
  );
  const finished = result.queries.find(row => row.type === 'QueryFinish');
  assert.ok(
    Number(finished?.logReads) > 0,
    'ClickHouse logged no finished read of proof.logs for this user',
  );
};
const SKIPPED =
  'Failed to process alert batch, skipping its alerts for this cycle';
const assertRefused = (result, logs, code) => {
  assert.deepEqual(result.histories, [], 'no history may be saved');
  assert.deepEqual(result.queries, [], 'no query may reach ClickHouse');
  const skipped = logs.filter(
    line => line.msg === SKIPPED && line.connectionId === result.connectionId,
  );
  assert.equal(skipped.length, 1, 'expected one skipped-batch log line');
  assert.match(JSON.stringify(skipped[0].error), code);
};
const REFUSED = /ConnectionCredentialUnavailable/;
const MANAGED_REFUSED = /Managed ClickSec alert read unavailable/;

const cleanup = async () => {
  for (const name of [...containers])
    await docker(['rm', '-f', '-v', name]).catch(() => undefined);
  for (const name of volumes)
    await docker(['volume', 'rm', name]).catch(() => undefined);
  await docker(['network', 'rm', network]).catch(() => undefined);
};
process.once('SIGINT', () => cleanup().finally(() => process.exit(130)));
process.once('SIGTERM', () => cleanup().finally(() => process.exit(143)));

let failure;
try {
  await docker(['network', 'create', '--internal', network]);
  containers.add(mongo);
  containers.add(clickhouse);
  await Promise.all([
    docker([
      ...['run', '-d', '--name', mongo, '--network', network],
      ...['--memory', '384m', '--memory-swap', '384m', MONGO_IMAGE],
      ...[
        '--replSet',
        'rs0',
        '--bind_ip_all',
        '--wiredTigerCacheSizeGB',
        '0.25',
      ],
    ]),
    docker([
      ...['run', '-d', '--name', clickhouse, '--network', network],
      ...['--memory', '704m', '--memory-swap', '704m'],
      ...[
        '-e',
        'CLICKHOUSE_USER=admin',
        '-e',
        `CLICKHOUSE_PASSWORD=${secret()}`,
      ],
      ...['-e', 'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1', CLICKHOUSE_IMAGE],
    ]),
  ]);
  await Promise.all([
    poll('ClickHouse', async () => (await sql('SELECT 1')).trim() === '1', 60),
    poll(
      'MongoDB',
      async () =>
        (
          await docker([
            ...['exec', mongo, 'mongosh', '--quiet', '--eval'],
            `try { rs.status() } catch { rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '${mongo}:27017' }] }) }
             db.hello().isWritablePrimary`,
          ])
        ).stdout.trim() === 'true',
      60,
    ),
  ]);
  // A steady 12 rows a minute, either side of now, so any window has 12.
  await sql(`
    CREATE DATABASE proof;
    CREATE TABLE proof.logs (Timestamp DateTime64(9), Body String)
      ENGINE = MergeTree ORDER BY Timestamp;
    INSERT INTO proof.logs
      SELECT toStartOfMinute(now()) - 1800 + number * 5, 'synthetic event'
      FROM numbers(${ROWS_PER_MINUTE * 60});`);

  // 1. The normal schedule in the full profile, with every kind of credential.
  {
    const volume = await newVolume('keys-scheduled');
    const seeded = await seed('scheduled', volume, [
      ...['encrypted', 'legacy', 'blank'],
      ...['missing', 'revoked', 'invalid'],
    ]);
    const wrong = await docker([
      ...['exec', clickhouse, 'clickhouse-client'],
      ...['--user', 'scheduled_encrypted', '--query', 'SELECT 1'],
    ]).then(
      () => 'accepted',
      error => String(error.stderr),
    );
    check('ClickHouse refuses the encrypted user without its password', () =>
      assert.match(wrong, /AUTHENTICATION_FAILED/),
    );
    const before = await keystoreSnapshot(volume);
    await save('scheduled-keystore-before.json', before);
    const logs = await work('scheduled', volume, { cron: true });
    const after = await keystoreSnapshot(volume);
    await save('scheduled-keystore-after.json', after);
    const result = await outcome('scheduled', seeded);
    check('scheduled: the worker used its own cron schedule', () =>
      assert.ok(logs.some(line => line.msg === 'In-app cron job is enabled')),
    );
    for (const kind of ['encrypted', 'legacy', 'blank'])
      check(`scheduled: the ${kind} connection is evaluated`, () =>
        assertEvaluated(result[kind]),
      );
    for (const kind of ['missing', 'revoked', 'invalid'])
      check(
        `scheduled: the ${kind} credential is refused, logged and never replaced by plaintext`,
        () => assertRefused(result[kind], logs, REFUSED),
      );
    check('scheduled: the keystore holds keys and is unchanged', () => {
      assert.ok(before.filter(file => file.name.endsWith('.key')).length >= 3);
      assert.deepEqual(after, before);
    });
  }

  // 2. The managed path returns before any connection password is looked at.
  {
    const volume = await newVolume('keys-managed');
    const seeded = await seed('managed', volume, ['reader']);
    // The stored connection cannot work, so only the binding can succeed.
    const binding = await newVolume('binding');
    await dockerWithInput(
      [
        ...['run', '--rm', '-i', '--name', `${prefix}-binding`, '-u', '0'],
        ...[
          '--network',
          'none',
          '--memory',
          '64m',
          '-v',
          `${binding}:/binding`,
        ],
        ...['--entrypoint', 'sh', image, '-c'],
        'umask 077 && cat > /binding/reads.json && chown node /binding/reads.json',
      ],
      JSON.stringify({
        version: 1,
        teams: [
          {
            teamId: seeded.team,
            connectionId: seeded.ids.reader.connection,
            database: 'proof',
            host: `http://${clickhouse}:8123`,
            ...seeded.connections.reader,
          },
        ],
      }),
    );
    await docker([
      ...['exec', mongo, 'mongosh', '--quiet', 'managed', '--eval'],
      `db.connections.updateMany({}, { $set: { username: 'nobody', passwordSecret: ObjectId() } })`,
    ]);
    const before = await keystoreSnapshot(volume);

    // Without a binding file the worker must refuse. This saves nothing, so
    // the same alert can be used again below.
    const refusedLogs = await work('managed', volume, {
      log: 'managed-unbound',
      extra: ['-e', 'CLICKSEC_MANAGED_READ_ENABLED=true'],
    });
    const refused = await outcome('managed', seeded, 'managed-unbound');
    check('managed: a missing binding is refused, not read directly', () =>
      assertRefused(refused.reader, refusedLogs, MANAGED_REFUSED),
    );

    const logs = await work('managed', volume, {
      extra: [
        ...['-v', `${binding}:/run/clicksec-binding:ro`],
        ...['-e', 'CLICKSEC_MANAGED_READ_ENABLED=true', '-e'],
        'CLICKSEC_MANAGED_READ_BINDINGS_FILE=/run/clicksec-binding/reads.json',
      ],
    });
    const after = await keystoreSnapshot(volume);
    const result = await outcome('managed', seeded);
    check('managed: the bound reader evaluates the alert', () => {
      assertEvaluated(result.reader);
      assert.ok(!logs.some(line => line.msg === SKIPPED));
    });
    check('managed: the keystore is unchanged', () =>
      assert.deepEqual(after, before),
    );
  }

  // 3. An empty keystore is refused and stays empty.
  {
    const seeded = await seed('nokeys', await newVolume('keys-nokeys'), [
      ...['encrypted', 'legacy'],
    ]);
    const empty = await newVolume('keys-empty');
    // Mount it once so Docker copies the folder's owner and mode from the image.
    await docker([
      ...['run', '--rm', '--name', `${prefix}-prepare`, '--memory', '64m'],
      ...['--network', 'none', '-v', `${empty}:${KEYSTORE}`],
      ...['--entrypoint', 'true', image],
    ]);
    const before = await keystoreSnapshot(empty);
    const logs = await work('nokeys', empty);
    const after = await keystoreSnapshot(empty);
    const result = await outcome('nokeys', seeded);
    check('empty keystore: the encrypted connection is refused', () =>
      assertRefused(result.encrypted, logs, REFUSED),
    );
    check('empty keystore: an unrelated connection is still evaluated', () =>
      assertEvaluated(result.legacy),
    );
    check('empty keystore: the worker creates no keys', () => {
      // Docker itself resets the owner of an empty volume on every mount, which
      // moves the folder's change time. Everything else must stay the same.
      const comparable = files =>
        files.map(({ changedNs: _changedNs, ...file }) => file);
      assert.equal(before.length, 1);
      assert.deepEqual(comparable(after), comparable(before));
    });
  }

  // 4. The same valid setup with the fix taken out, to show this check can
  // see the original fault.
  {
    const volume = await newVolume('keys-control');
    const seeded = await seed('control', volume, ['encrypted', 'legacy']);
    const provider = 'tasks/checkAlerts/providers/default.js';
    const { stdout: original } = await docker([
      ...['run', '--rm', '--name', `${prefix}-copy`, '--memory', '64m'],
      ...['--network', 'none', '--entrypoint', 'cat', image],
      `${BUILD}/${provider}`,
    ]);
    const call =
      'await (0, secrets_1.initializeExistingPipelineCryptoRuntime)();';
    assert.equal(original.split(call).length, 2, 'expected one call to remove');
    const patched = join(output, 'control-default.js');
    await writeFile(patched, original.replace(call, ''));
    const logs = await work('control', volume, {
      extra: ['-v', `${patched}:${BUILD}/${provider}:ro`],
    });
    const result = await outcome('control', seeded);
    check('control: without the fix the valid connection is skipped', () =>
      assertRefused(result.encrypted, logs, REFUSED),
    );
    check('control: without the fix the legacy connection still works', () =>
      assertEvaluated(result.legacy),
    );
  }
} catch (error) {
  failure = redact(String(error.stack ?? error));
  console.log(failure);
} finally {
  await cleanup();
}

const { stdout: imageId } = await docker([
  ...['image', 'inspect', '-f', '{{.Id}}', image],
]);
const passed = !failure && checks.every(entry => entry.ok);
await save('result.json', {
  image,
  imageId: imageId.trim(),
  passed,
  failure,
  checks,
});
console.log(
  `${checks.filter(entry => entry.ok).length} of ${checks.length} checks passed${failure ? ', and the run stopped early' : ''}`,
);
process.exit(passed ? 0 : 1);
