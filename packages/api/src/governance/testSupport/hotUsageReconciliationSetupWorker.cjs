'use strict';

// This private worker has no public command surface. It verifies the parent-pinned
// build before loading API modules, and exposes only the four fixed cost cases.
const { createHash, randomBytes } = module.require('node:crypto');
const fs = module.require('node:fs');
const path = module.require('node:path');
const { promisify } = module.require('node:util');
const { execFile } = module.require('node:child_process');
const net = module.require('node:net');
const Module = module.require('node:module');
const execute = promisify(execFile);
const hotTables = [
  'otel_logs',
  'otel_traces',
  'otel_metrics_gauge',
  'otel_metrics_sum',
  'otel_metrics_histogram',
  'otel_metrics_exponential_histogram',
  'otel_metrics_summary',
  'hyperdx_sessions',
];
const seeds = [
  '00002_otel_logs.sql',
  '00003_otel_metrics.sql',
  '00004_hyperdx_sessions.sql',
  '00005_otel_traces.sql',
  '00009_clicksec_event_dedup.sql',
  '00012_clicksec_archive_receipts.sql',
];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function regularBytes(file, limit = 8 * 1024 * 1024) {
  const descriptor = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const entry = fs.fstatSync(descriptor);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit)
      throw new Error('refused');
    const chunks = [];
    let length = 0;
    while (length <= limit) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, limit + 1 - length));
      const count = fs.readSync(descriptor, chunk, 0, chunk.length, length);
      if (count === 0) return Buffer.concat(chunks, length);
      length += count;
      chunks.push(chunk.subarray(0, count));
    }
    throw new Error('refused');
  } finally {
    fs.closeSync(descriptor);
  }
}
function inventory(directory, accept) {
  const entries = [];
  const visit = (folder, prefix) => {
    if (!fs.lstatSync(folder).isDirectory()) throw new Error('refused');
    for (const name of fs.readdirSync(folder).sort()) {
      if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new Error('refused');
      const target = path.join(folder, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const entry = fs.lstatSync(target);
      if (entry.isSymbolicLink()) throw new Error('refused');
      if (entry.isDirectory()) visit(target, relative);
      else if (entry.isFile() && accept(relative)) {
        entries.push({ path: relative, sha256: digest(regularBytes(target)) });
        if (entries.length > 4096) throw new Error('refused');
      } else if (!entry.isFile()) throw new Error('refused');
    }
  };
  visit(directory, '');
  return entries;
}
function verifyBuildManifest(apiRoot, file, expectedDigest) {
  if (
    typeof file !== 'string' ||
    !path.isAbsolute(file) ||
    !/^[a-f0-9]{64}$/.test(expectedDigest ?? '')
  )
    throw new Error('refused');
  const entry = fs.lstatSync(file);
  if (
    !entry.isFile() ||
    entry.isSymbolicLink() ||
    (entry.mode & 0o077) !== 0 ||
    entry.uid !== process.getuid()
  )
    throw new Error('refused');
  const parent = fs.lstatSync(path.dirname(file));
  if (
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    (parent.mode & 0o077) !== 0 ||
    parent.uid !== process.getuid()
  )
    throw new Error('refused');
  const bytes = regularBytes(file, 5 * 1024 * 1024);
  if (digest(bytes) !== expectedDigest) throw new Error('refused');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (
    Object.keys(manifest).sort().join(',') !==
      'buildReceiptSha256,files,runtime,sourceRoot,version' ||
    manifest.version !== 'clicksec.hot-usage-build.v1' ||
    manifest.sourceRoot !== apiRoot ||
    !/^[a-f0-9]{64}$/.test(manifest.buildReceiptSha256 ?? '') ||
    !Array.isArray(manifest.files) ||
    !manifest.runtime ||
    Object.keys(manifest.runtime).sort().join(',') !==
      'modules,nodeExecutableSha256,nodeVersion' ||
    manifest.runtime.nodeVersion !== process.version ||
    manifest.runtime.nodeExecutableSha256 !==
      digest(regularBytes(process.execPath, 128 * 1024 * 1024)) ||
    !Array.isArray(manifest.runtime.modules) ||
    manifest.runtime.modules.length > 4096
  )
    throw new Error('refused');
  const scopes = new Map([
    [
      'api-source',
      [
        path.join(apiRoot, 'src'),
        name => /\.(?:ts|tsx|cjs)$/.test(name) && !/\.test\.tsx?$/.test(name),
      ],
    ],
    ['api-build', [path.join(apiRoot, 'build'), () => true]],
    [
      'common-source',
      [
        path.resolve(apiRoot, '../common-utils/src'),
        name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name),
      ],
    ],
    [
      'common-dist',
      [path.resolve(apiRoot, '../common-utils/dist'), () => true],
    ],
  ]);
  const actual = [];
  const admitted = new Map();
  for (const [scope, [directory, accept]] of scopes) {
    for (const item of inventory(directory, accept)) {
      actual.push({ path: `${scope}/${item.path}`, sha256: item.sha256 });
      if (scope === 'api-build' || scope === 'common-dist')
        admitted.set(path.join(directory, item.path), item.sha256);
    }
  }
  for (const seed of seeds)
    actual.push({
      path: `schema/${seed}`,
      sha256: digest(
        regularBytes(
          path.resolve(
            apiRoot,
            '../../docker/otel-collector/schema/seed',
            seed,
          ),
        ),
      ),
    });
  actual.sort((a, b) => a.path.localeCompare(b.path));
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files))
    throw new Error('refused');
  for (const item of manifest.runtime.modules) {
    if (
      !item ||
      Object.keys(item).sort().join(',') !== 'path,sha256' ||
      typeof item.path !== 'string' ||
      !path.isAbsolute(item.path) ||
      path.resolve(item.path) !== item.path ||
      !/^[a-f0-9]{64}$/.test(item.sha256 ?? '') ||
      admitted.has(item.path) ||
      fs.realpathSync(item.path) !== item.path ||
      digest(regularBytes(item.path, 128 * 1024 * 1024)) !== item.sha256
    )
      throw new Error('refused');
    admitted.set(item.path, item.sha256);
  }
  return { buildReceiptSha256: manifest.buildReceiptSha256, admitted };
}
function installVerifiedLoader(admitted) {
  const load = Module._load;
  Module._load = function (request, parent, isMain) {
    if (!Module.isBuiltin(request)) {
      const filename = Module._resolveFilename(request, parent, isMain);
      if (
        typeof filename !== 'string' ||
        fs.realpathSync(filename) !== filename ||
        !admitted.has(filename) ||
        digest(regularBytes(filename, 128 * 1024 * 1024)) !==
          admitted.get(filename)
      )
        throw new Error('refused');
    }
    return load.call(this, request, parent, isMain);
  };
}
function guardProvisioningSpawn(apiRoot) {
  const childProcesses = module.require('node:child_process');
  const spawn = childProcesses.spawn;
  const target = path.join(
    apiRoot,
    'build/services/provisioning/managedProvisioningWorker.js',
  );
  childProcesses.spawn = function (command, args, options) {
    if (
      command !== 'flock' ||
      !Array.isArray(args) ||
      args[5] !== process.execPath ||
      args[6] !== target ||
      args[0] !== '--exclusive' ||
      args[1] !== '--timeout' ||
      args[2] !== '30' ||
      args[3] !== '--no-fork' ||
      args.length !== 8 ||
      options?.detached === true
    )
      throw new Error('refused');
    return spawn.call(
      this,
      command,
      [...args.slice(0, 6), __filename, '--managed-provision', target, args[7]],
      {
        ...options,
        env: {
          ...options.env,
          CLICKSEC_HOT_USAGE_BUILD_MANIFEST:
            process.env.CLICKSEC_HOT_USAGE_BUILD_MANIFEST,
          CLICKSEC_HOT_USAGE_BUILD_MANIFEST_SHA256:
            process.env.CLICKSEC_HOT_USAGE_BUILD_MANIFEST_SHA256,
        },
      },
    );
  };
}
function checkIdentity(identity) {
  if (
    !identity ||
    Object.keys(identity).sort().join(',') !==
      'containers,dev,directory,ino,owner' ||
    !/^clicksec-hot-cost-[a-zA-Z0-9-]{1,100}$/.test(identity.owner) ||
    !path.isAbsolute(identity.directory) ||
    !Number.isSafeInteger(identity.dev) ||
    !Number.isSafeInteger(identity.ino)
  )
    throw new Error('refused');
  const entry = fs.lstatSync(identity.directory);
  if (
    !entry.isDirectory() ||
    entry.isSymbolicLink() ||
    entry.dev !== identity.dev ||
    entry.ino !== identity.ino ||
    (entry.mode & 0o077) !== 0 ||
    entry.uid !== process.getuid()
  )
    throw new Error('refused');
  const expected = {
    hot: `${identity.owner}-ch`,
    storage: `${identity.owner}-s3`,
    mongo: `${identity.owner}-mongo`,
  };
  if (JSON.stringify(identity.containers) !== JSON.stringify(expected))
    throw new Error('refused');
}
async function availablePort() {
  const server = net.createServer();
  await new Promise((yes, no) => {
    server.once('error', no);
    server.listen(0, '127.0.0.1', yes);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('refused');
  await new Promise((yes, no) =>
    server.close(error => (error ? no(error) : yes())),
  );
  return address.port;
}
async function waitFor(probe) {
  const until = Date.now() + 12_000;
  while (Date.now() < until) {
    try {
      if (await probe()) return;
    } catch {
      /* The supervisor owns the unchanged outer lifetime. */
    }
    await new Promise(done => setTimeout(done, 100));
  }
  throw new Error('refused');
}
async function initialize(identity) {
  const apiRoot = path.resolve(__dirname, '../../..');
  const verified = verifyBuildManifest(
    apiRoot,
    process.env.CLICKSEC_HOT_USAGE_BUILD_MANIFEST,
    process.env.CLICKSEC_HOT_USAGE_BUILD_MANIFEST_SHA256,
  );
  installVerifiedLoader(verified.admitted);
  guardProvisioningSpawn(apiRoot);
  checkIdentity(identity);
  if (
    process.platform !== 'linux' ||
    typeof globalThis.fetch !== 'function' ||
    globalThis.fetch._isMockFunction === true
  )
    throw new Error('refused');
  const { createNativeClient } = module.require(
    '@hyperdx/common-utils/dist/clickhouse/node',
  );
  const mongoose = module.require('mongoose');
  const express = module.require('express');
  const session = module.require('express-session');
  const supertest = module.require('supertest');
  const rootRouter = module.require(
    path.join(apiRoot, 'build/routers/api/root.js'),
  ).default;
  const governance = module.require(
    path.join(apiRoot, 'build/routers/api/governance.js'),
  ).default;
  const passport = module.require(
    path.join(apiRoot, 'build/utils/passport.js'),
  ).default;
  const { validateUserAccessKey } = module.require(
    path.join(apiRoot, 'build/middleware/auth.js'),
  );
  const User = module.require(
    path.join(apiRoot, 'build/models/user.js'),
  ).default;
  const { getManagedTenantBinding } = module.require(
    path.join(apiRoot, 'build/services/clicksecManagedTenantBinding.js'),
  );
  const ports = await Promise.all([
    availablePort(),
    availablePort(),
    availablePort(),
    availablePort(),
  ]);
  if (new Set(ports).size !== 4) throw new Error('refused');
  const [http, tcp, s3, mongo] = ports;
  const configuration = {
    clickhouseUrl: `http://127.0.0.1:${http}`,
    clickhouseUser: 'proof',
    clickhousePassword: randomBytes(24).toString('hex'),
    storageEndpoint: `http://127.0.0.1:${s3}`,
    storageBucket: 'hot-usage-proof',
    storageAccessKey: randomBytes(16).toString('hex'),
    storageSecretKey: randomBytes(24).toString('hex'),
  };
  const encryptionKey = randomBytes(32).toString('base64');
  const command = args =>
    execute('docker', args, {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH, RUSTFS_SSE_S3_MASTER_KEY: encryptionKey },
    });
  const launch = (name, memory, args) =>
    command([
      'run',
      '--pull',
      'never',
      '--name',
      name,
      '--label',
      `clicksec.runtime.owner=${identity.owner}`,
      '-d',
      '--cpus',
      '1',
      '--memory',
      memory,
      '--memory-swap',
      memory,
      ...args,
    ]);
  const portsFile = path.join(identity.directory, 'ports.xml');
  fs.writeFileSync(
    portsFile,
    `<clickhouse><http_port>${http}</http_port><tcp_port>${tcp}</tcp_port><listen_host replace="replace">127.0.0.1</listen_host><interserver_http_port remove="remove"/><max_thread_pool_size>512</max_thread_pool_size><background_pool_size>16</background_pool_size><background_merges_mutations_concurrency_ratio>2</background_merges_mutations_concurrency_ratio><background_schedule_pool_size>4</background_schedule_pool_size><background_message_broker_schedule_pool_size>4</background_message_broker_schedule_pool_size><background_buffer_flush_schedule_pool_size>4</background_buffer_flush_schedule_pool_size></clickhouse>`,
    { mode: 0o644, flag: 'wx' },
  );
  await launch(identity.containers.hot, '1g', [
    '--network',
    'host',
    '--mount',
    `type=bind,src=${portsFile},dst=/etc/clickhouse-server/config.d/ports.xml,readonly`,
    '-e',
    'CLICKHOUSE_USER=proof',
    '-e',
    `CLICKHOUSE_PASSWORD=${configuration.clickhousePassword}`,
    '-e',
    'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',
    'clickhouse/clickhouse-server:26.8-alpine',
  ]);
  await launch(identity.containers.storage, '512m', [
    '-p',
    `127.0.0.1:${s3}:9000`,
    '-e',
    `RUSTFS_ACCESS_KEY=${configuration.storageAccessKey}`,
    '-e',
    `RUSTFS_SECRET_KEY=${configuration.storageSecretKey}`,
    '-e',
    'RUSTFS_VOLUMES=/data',
    '-e',
    'RUSTFS_SSE_S3_MASTER_KEY',
    'rustfs/rustfs:1.0.0-rc.5',
  ]);
  await launch(identity.containers.mongo, '512m', [
    '--network',
    'host',
    'mongo:8.0-noble',
    'mongod',
    '--replSet',
    'hotUsageProof',
    '--port',
    String(mongo),
    '--bind_ip',
    '127.0.0.1',
  ]);
  await waitFor(
    async () =>
      (
        await fetch(`${configuration.clickhouseUrl}/ping`, {
          signal: AbortSignal.timeout(500),
        })
      ).ok,
  );
  await waitFor(async () => {
    const result = await execute(
      'curl',
      [
        '--silent',
        '--max-time',
        '1',
        `${configuration.storageEndpoint}/health`,
      ],
      { timeout: 1_500 },
    );
    return JSON.parse(result.stdout).status === 'ok';
  });
  const mongoExec = script =>
    command([
      'exec',
      identity.containers.mongo,
      'mongosh',
      '--quiet',
      '--port',
      String(mongo),
      '--eval',
      script,
    ]);
  await waitFor(async () => {
    await mongoExec('db.adminCommand({ping:1})');
    return true;
  });
  await mongoExec(
    `rs.initiate({_id:'hotUsageProof',members:[{_id:0,host:'127.0.0.1:${mongo}'}]})`,
  );
  await waitFor(
    async () =>
      (await mongoExec('db.hello().isWritablePrimary')).stdout.trim() ===
      'true',
  );
  const seedDirectory = path.join(identity.directory, 'managed-seed');
  fs.mkdirSync(seedDirectory, { mode: 0o700 });
  for (const seed of seeds)
    fs.writeFileSync(
      path.join(seedDirectory, seed),
      regularBytes(
        path.resolve(apiRoot, '../../docker/otel-collector/schema/seed', seed),
      ),
      { mode: 0o600, flag: 'wx' },
    );
  const configFile = path.join(identity.directory, 'managed-admin.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      version: 1,
      host: configuration.clickhouseUrl,
      endpoint: `tcp://127.0.0.1:${tcp}`,
      username: configuration.clickhouseUser,
      password: configuration.clickhousePassword,
      schemaDirectory: seedDirectory,
      filesystem: 'local-posix',
    }),
    { mode: 0o600, flag: 'wx' },
  );
  const mongoUri = `mongodb://127.0.0.1:${mongo}/${identity.owner}?replicaSet=hotUsageProof`;
  Object.assign(process.env, {
    MONGO_URI: mongoUri,
    CLICKSEC_MANAGED_PROVISIONING_ENABLED: 'true',
    CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE: configFile,
    CLICKSEC_MANAGED_TENANT_BINDINGS_FILE: path.join(
      identity.directory,
      'registry.json',
    ),
    CLICKSEC_LAKE_CLICKHOUSE_URL: configuration.clickhouseUrl,
    CLICKSEC_LAKE_CLICKHOUSE_USER: configuration.clickhouseUser,
    CLICKSEC_LAKE_CLICKHOUSE_PASSWORD: configuration.clickhousePassword,
    CLICKSEC_LAKE_STORAGE_ENDPOINT: configuration.storageEndpoint,
    CLICKSEC_LAKE_STORAGE_BUCKET: configuration.storageBucket,
    CLICKSEC_LAKE_STORAGE_ACCESS_KEY: configuration.storageAccessKey,
    CLICKSEC_LAKE_STORAGE_SECRET_KEY: configuration.storageSecretKey,
  });
  if (mongoose.connection.readyState !== 0) throw new Error('refused');
  await mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 3_000,
    connectTimeoutMS: 3_000,
  });
  const registration = express();
  registration.use(express.json());
  registration.use(
    session({
      secret: randomBytes(32).toString('hex'),
      resave: false,
      saveUninitialized: false,
    }),
  );
  registration.use(passport.initialize());
  registration.use(passport.session());
  registration.use('/api', rootRouter);
  const email = `${identity.owner}@example.test`;
  const password = `Hot-Usage-${randomBytes(16).toString('hex')}!`;
  const registered = await supertest(registration)
    .post('/api/register/password')
    .send({ email, password, confirmPassword: password });
  if (registered.status !== 200) throw new Error('refused');
  const user = await User.findOne({ email });
  if (
    !user?.team ||
    typeof user.accessKey !== 'string' ||
    user.accessKey.length === 0
  )
    throw new Error('refused');
  const teamId = user.team.toString();
  const tenant = await getManagedTenantBinding(teamId);
  if (!tenant.active) throw new Error('refused');
  const admin = createNativeClient({
    url: configuration.clickhouseUrl,
    username: configuration.clickhouseUser,
    password: configuration.clickhousePassword,
    log: { level: 127 },
  });
  const writer = createNativeClient({
    url: tenant.host,
    ...tenant.active.writer,
    log: { level: 127 },
  });
  const setting = await (
    await admin.query({
      query: "SELECT value FROM system.settings WHERE name = 'join_use_nulls'",
      format: 'JSONEachRow',
    })
  ).json();
  if (setting.length !== 1 || setting[0].value !== '0')
    throw new Error('refused');
  for (const table of hotTables)
    await admin.command({
      query: `SYSTEM STOP MERGES ${tenant.database}.${table}`,
    });
  const app = express();
  app.use(express.json());
  app.use('/governance', validateUserAccessKey, governance);
  app.use((_error, _req, response, _next) =>
    response.status(500).json({ message: 'Owned hot-usage request failed' }),
  );
  const api = supertest(app);
  const authorization = `Bearer ${user.accessKey}`;
  const foreignDatabase = `cs_usage_foreign_${randomBytes(16).toString('hex')}`;
  const secrets = [
    configuration.clickhousePassword,
    configuration.storageAccessKey,
    configuration.storageSecretKey,
    tenant.active.writer.password,
    tenant.active.reader.password,
    authorization,
    user.accessKey,
    password,
    mongoUri,
  ];
  if (secrets.some(secret => typeof secret !== 'string' || secret.length === 0))
    throw new Error('refused');
  return {
    metadata: {
      teamId,
      database: tenant.database,
      foreignDatabase,
      joinUseNulls: '0',
    },
    async call(request) {
      switch (request.operation) {
        case 'usage': {
          const response = await api
            .post('/governance/usage')
            .set('Authorization', authorization)
            .send({ currency: 'USD', hotGiBMonth: '7.123456' });
          const serialized = JSON.stringify(response.body);
          if (
            response.status !== 200 ||
            secrets.some(secret => serialized.includes(secret))
          )
            throw new Error('refused');
          return response.body;
        }
        case 'observe': {
          if (request.database !== 'owned' && request.database !== 'foreign')
            throw new Error('refused');
          const database =
            request.database === 'owned' ? tenant.database : foreignDatabase;
          return (
            await admin.query({
              query: `SELECT table, name AS partName, toString(rows) AS rows, toString(data_compressed_bytes) AS compressedBytes, toString(data_uncompressed_bytes) AS uncompressedBytes FROM system.parts WHERE active AND database = {database:String} ORDER BY table,name LIMIT 257`,
              query_params: { database },
              clickhouse_settings: {
                max_execution_time: 15,
                max_threads: 2,
                max_result_rows: '257',
              },
              format: 'JSONEachRow',
            })
          ).json();
        }
        case 'populate':
          for (const [index, table] of hotTables.entries()) {
            const column = table.startsWith('otel_metrics')
              ? 'TimeUnix'
              : 'Timestamp';
            const values = Array.from(
              { length: index + 1 },
              (_, offset) =>
                `(toDateTime64('2026-10-07 12:00:${String(offset).padStart(2, '0')}',9))`,
            ).join(',');
            await writer.command({
              query: `INSERT INTO ${tenant.database}.${table} (${column}) VALUES ${values}`,
            });
          }
          return null;
        case 'foreign': {
          await admin.command({ query: `CREATE DATABASE ${foreignDatabase}` });
          await admin.command({
            query: `CREATE TABLE ${foreignDatabase}.otel_logs (Timestamp DateTime64(9), Body String) ENGINE=MergeTree ORDER BY Timestamp`,
          });
          await admin.command({
            query: `INSERT INTO ${foreignDatabase}.otel_logs SELECT toDateTime64('2026-10-07 12:00:00',9)+toIntervalSecond(number),concat('foreign-',toString(number)) FROM numbers(512)`,
          });
          return null;
        }
        case 'rename':
          if (typeof request.missing !== 'boolean') throw new Error('refused');
          await admin.command({
            query: request.missing
              ? `RENAME TABLE ${tenant.database}.hyperdx_sessions TO ${tenant.database}.usage_original_sessions`
              : `RENAME TABLE ${tenant.database}.usage_original_sessions TO ${tenant.database}.hyperdx_sessions`,
          });
          return null;
        default:
          throw new Error('refused');
      }
    },
    async close() {
      await Promise.allSettled([
        writer.close(),
        admin.close(),
        mongoose.disconnect(),
      ]);
    },
  };
}
async function main() {
  let runtime;
  let inFlight = false;
  process.on('SIGTERM', () => {
    void Promise.resolve(runtime?.close()).finally(() => {
      process.disconnect?.();
      process.exitCode = 0;
    });
  });
  process.on('message', async value => {
    if (
      inFlight ||
      !value ||
      !Number.isSafeInteger(value.id) ||
      value.id < 1 ||
      !value.request
    ) {
      process.disconnect?.();
      process.exitCode = 1;
      return;
    }
    inFlight = true;
    try {
      const { operation } = value.request;
      if (operation === 'setup') {
        if (runtime) throw new Error('refused');
        runtime = await initialize(value.identity);
      } else if (!runtime) throw new Error('refused');
      const data =
        operation === 'setup'
          ? runtime.metadata
          : await runtime.call(value.request);
      process.send?.({ id: value.id, ok: true, data });
    } catch {
      process.send?.({ id: value.id, ok: false });
      if (!runtime) {
        process.disconnect?.();
        process.exitCode = 1;
      }
    } finally {
      inFlight = false;
    }
  });
}
module.exports = {
  verifyBuildManifest,
  checkIdentity,
  regularBytes,
  seeds,
  hotTables,
};
if (require.main === module) {
  if (process.argv[2] === '--managed-provision') {
    try {
      const apiRoot = path.resolve(__dirname, '../../..');
      const target = path.join(
        apiRoot,
        'build/services/provisioning/managedProvisioningWorker.js',
      );
      if (process.argv.length !== 5 || process.argv[3] !== target)
        throw new Error('refused');
      const verified = verifyBuildManifest(
        apiRoot,
        process.env.CLICKSEC_HOT_USAGE_BUILD_MANIFEST,
        process.env.CLICKSEC_HOT_USAGE_BUILD_MANIFEST_SHA256,
      );
      installVerifiedLoader(verified.admitted);
      process.argv = [process.execPath, target, process.argv[4]];
      Module._load(target, null, true);
    } catch {
      process.exitCode = 1;
    }
  } else void main();
}
