import { randomBytes } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';

import {
  availablePort,
  execFile,
  waitFor,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { nativeProductBaseDocker } from '@/lake/testSupport/nativeProductBaseDocker';
import {
  createOwnedFileFixture,
  readManagedSchemaSeed,
} from '@/testSupport/ownedFileFixture';

export async function createArchiveLiveFixture(
  options: { boundedResources?: boolean } = {},
) {
  const files = await createOwnedFileFixture('clicksec-native-archive-');
  const { directory } = files;
  const prefix = `clicksec-archive-${process.pid}-${randomBytes(4).toString('hex')}`;
  const ports = await Promise.all([
    availablePort(),
    availablePort(),
    availablePort(),
    availablePort(),
  ]);
  const [http, tcp, s3, mongo] = ports;
  const names = [`${prefix}-ch`, `${prefix}-s3`, `${prefix}-mongo`];
  const started: string[] = [];
  const encryptionKey = randomBytes(32).toString('base64');
  const bounded = options.boundedResources
    ? nativeProductBaseDocker(prefix, names[0], encryptionKey)
    : undefined;
  const access = 'archive-proof-access';
  const secret = 'archive-proof-disposable-secret';
  const bucket = 'native-archive-proof';
  const endpoint = `http://127.0.0.1:${s3}`;
  const configuration = {
    enabled: true,
    clickhouseUrl: `http://127.0.0.1:${http}`,
    clickhouseUser: 'proof',
    clickhousePassword: 'proof-disposable-password',
    storageEndpoint: endpoint,
    storageBucket: bucket,
    storageAccessKey: access,
    storageSecretKey: secret,
    staleAfterMs: 30000,
    observationPrecisionMs: 1000,
  };
  const client = createNativeClient({
    url: configuration.clickhouseUrl,
    username: configuration.clickhouseUser,
    password: configuration.clickhousePassword,
  });
  const signed = [
    '--silent',
    '--show-error',
    '--fail-with-body',
    '--max-time',
    '10',
    '--aws-sigv4',
    'aws:amz:us-east-1:s3',
    '--user',
    `${access}:${secret}`,
  ];
  const request = (resource: string, args: string[] = []) =>
    execFile('curl', [...signed, ...args, `${endpoint}/${resource}`]);
  const close = async () => {
    await mongoose.disconnect();
    await client.close();
    if (bounded) await bounded.close();
    else
      for (const name of started.reverse())
        await execFile('docker', ['rm', '-f', name]);
    await files.close();
  };
  try {
    await files.write(
      files.path('ports.xml'),
      `<clickhouse><http_port>${http}</http_port><tcp_port>${tcp}</tcp_port><listen_host replace="replace">127.0.0.1</listen_host><interserver_http_port remove="remove"/><max_thread_pool_size>512</max_thread_pool_size><background_pool_size>16</background_pool_size><background_merges_mutations_concurrency_ratio>2</background_merges_mutations_concurrency_ratio><background_schedule_pool_size>4</background_schedule_pool_size><background_message_broker_schedule_pool_size>4</background_message_broker_schedule_pool_size><background_buffer_flush_schedule_pool_size>4</background_buffer_flush_schedule_pool_size></clickhouse>`,
      { mode: 0o644 },
    );
    const launch = async (
      name: string,
      args: string[],
      env?: NodeJS.ProcessEnv,
    ) => {
      if (bounded) {
        await bounded.launch(name, args);
        started.push(name);
        return;
      }
      await execFile(
        'docker',
        [
          'run',
          '-d',
          '--pull',
          'never',
          '--name',
          name,
          '--label',
          `clicksec.runtime.owner=${prefix}`,
          ...args,
        ],
        { env: env ?? process.env },
      );
      started.push(name);
    };
    await launch(names[0], [
      '--network',
      'host',
      '--mount',
      `type=bind,src=${files.path('ports.xml')},dst=/etc/clickhouse-server/config.d/ports.xml,readonly`,
      '-e',
      'CLICKHOUSE_USER=proof',
      '-e',
      'CLICKHOUSE_PASSWORD=proof-disposable-password',
      '-e',
      'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',
      'clickhouse/clickhouse-server:26.8-alpine',
    ]);
    await launch(
      names[1],
      [
        '-p',
        `127.0.0.1:${s3}:9000`,
        '-e',
        `RUSTFS_ACCESS_KEY=${access}`,
        '-e',
        `RUSTFS_SECRET_KEY=${secret}`,
        '-e',
        'RUSTFS_VOLUMES=/data',
        '-e',
        'RUSTFS_SSE_S3_MASTER_KEY',
        'rustfs/rustfs:1.0.0-rc.5',
      ],
      {
        ...process.env,
        RUSTFS_SSE_S3_MASTER_KEY: encryptionKey,
      },
    );
    await launch(names[2], [
      '--network',
      'host',
      'mongo:8.0-noble',
      'mongod',
      '--replSet',
      'archiveProof',
      '--port',
      String(mongo),
      '--bind_ip',
      '127.0.0.1',
    ]);
    await waitFor(async () => {
      const response = await fetch(`${configuration.clickhouseUrl}/ping`, {
        signal: AbortSignal.timeout(1000),
      });
      return response.ok;
    }, 60000);
    await waitFor(async () => {
      const r = await execFile('curl', [
        '--silent',
        '--max-time',
        '3',
        `${endpoint}/health`,
      ]);
      return JSON.parse(r.stdout).status === 'ok';
    }, 60000);
    await waitFor(async () => {
      await request(bucket, ['-X', 'PUT']);
      return true;
    });
    await request(`${bucket}?encryption`, [
      '-X',
      'PUT',
      '-H',
      'Content-Type: application/xml',
      '--data-binary',
      '<ServerSideEncryptionConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>',
    ]);
    await request(`${bucket}?versioning`, [
      '-X',
      'PUT',
      '-H',
      'Content-Type: application/xml',
      '--data-binary',
      '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>',
    ]);
    await waitFor(async () => {
      await execFile('docker', [
        'exec',
        names[2],
        'mongosh',
        '--quiet',
        '--port',
        String(mongo),
        '--eval',
        'db.adminCommand({ping:1})',
      ]);
      return true;
    }, 60000);
    await execFile('docker', [
      'exec',
      names[2],
      'mongosh',
      '--quiet',
      '--port',
      String(mongo),
      '--eval',
      `rs.initiate({_id:'archiveProof',members:[{_id:0,host:'127.0.0.1:${mongo}'}]})`,
    ]);
    await waitFor(async () => {
      const r = await execFile('docker', [
        'exec',
        names[2],
        'mongosh',
        '--quiet',
        '--port',
        String(mongo),
        '--eval',
        'db.hello().isWritablePrimary',
      ]);
      return r.stdout.includes('true');
    });
    await mongoose.connect(
      `mongodb://127.0.0.1:${mongo}/${prefix}?replicaSet=archiveProof`,
    );
    for (const file of [
      '00002_otel_logs.sql',
      '00003_otel_metrics.sql',
      '00005_otel_traces.sql',
      '00009_clicksec_event_dedup.sql',
      '00012_clicksec_archive_receipts.sql',
    ]) {
      const seed = await readManagedSchemaSeed(file);
      const sql = seed
        .replaceAll('${DATABASE}', 'default')
        .replaceAll('${TABLES_TTL}', 'INTERVAL 36500 DAY');
      for (const statement of sql
        .replace(/^\s*--.*$/gm, '')
        .split(';')
        .map(s => s.trim())
        .filter(Boolean))
        await client.command({ query: statement });
    }
    const tables = [
      'otel_logs',
      'otel_traces',
      'otel_metrics_gauge',
      'otel_metrics_sum',
      'otel_metrics_histogram',
      'otel_metrics_exponential_histogram',
      'otel_metrics_summary',
    ];
    for (const table of tables)
      await client.command({
        query: `ALTER TABLE default.${table} REMOVE TTL`,
      });
    return {
      configuration,
      client,
      request,
      bucket,
      close,
      directory,
      files,
      tcpEndpoint: `tcp://127.0.0.1:${tcp}`,
      mongoUri: `mongodb://127.0.0.1:${mongo}/${prefix}?replicaSet=archiveProof`,
      containers: { hot: names[0], storage: names[1], mongo: names[2] },
    };
  } catch (error) {
    const diagnostics = started.includes(names[0])
      ? JSON.stringify(
          await Promise.all([
            execFile('docker', ['logs', '--tail', '50', names[0]]),
            execFile('docker', [
              'inspect',
              '--format',
              '{{json .State}}',
              names[0],
            ]),
          ]).catch(() => []),
        )
      : '';
    await close();
    throw new Error(`${String(error)}; ClickHouse=${diagnostics}`);
  }
}
