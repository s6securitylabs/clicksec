import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { MetricsDataType, SourceKind } from '@hyperdx/common-utils/dist/types';

import {
  availablePort,
  clickhouseImage,
  execFile,
  image,
  run,
  waitFor,
  writeFixtureFile,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { createControlledOtlpSink } from '@/__tests__/pipelineRetryOverflowLiveTestUtils';
import { getLoggedInAgent, getServer } from '@/fixtures';
import Connection from '@/models/connection';
import { MetricSource } from '@/models/source';
import Team from '@/models/team';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { destinationRuntimeIdentity } from '@/pipelines/destinationRuntimeIdentity';
import type { PipelineDefinition } from '@/pipelines/schema';

export const FAILING_ID = '74000000-0000-4000-8000-000000000001';
export const PEER_ID = '74000000-0000-4000-8000-000000000002';
export const SAMPLE_SECONDS = 15;
const FAILING_SOURCE_PORT = 5514;
const PEER_SOURCE_PORT = 5515;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const requireRecord = (value: unknown, label: string) => {
  if (!isRecord(value)) throw new Error(`Expected ${label} to be an object`);
  return value;
};

export const requirePropertyRecord = (
  value: Record<string, unknown>,
  property: string,
) => requireRecord(Reflect.get(value, property), property);

export const requirePropertyNumber = (
  value: Record<string, unknown>,
  property: string,
) => {
  const result: unknown = Reflect.get(value, property);
  if (typeof result !== 'number') {
    throw new Error(`Expected ${property} to be a number`);
  }
  return result;
};

export const pipelineDefinition = (
  failingSinkPort: number,
  peerSinkPort: number,
): PipelineDefinition => ({
  schemaVersion: 1,
  version: 1,
  name: 'Live delivery snapshot closure',
  enabled: true,
  target: { role: 'gateway' },
  sources: [
    {
      name: 'failing-in',
      kind: 'syslog',
      listenPort: FAILING_SOURCE_PORT,
      protocol: 'tcp',
      format: 'rfc5424',
    },
    { name: 'peer-in', kind: 'hostmetrics', scrapers: ['cpu'] },
  ],
  processors: [],
  routes: [
    { from: 'failing-in', to: 'failing' },
    { from: 'peer-in', to: 'peer' },
  ],
  destinations: [
    {
      destinationId: FAILING_ID,
      name: 'failing',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: `https://failing-sink.example.test:${failingSinkPort}`,
    },
    {
      destinationId: PEER_ID,
      name: 'peer',
      kind: 'otlp-http',
      enabled: true,
      signals: ['metrics'],
      endpoint: `https://peer-sink.example.test:${peerSinkPort}`,
    },
  ],
});

const boundedFailingExporter = (serialized: string, exporterId: string) => {
  const parsed: unknown = JSON.parse(serialized);
  const config = requireRecord(parsed, 'Collector config');
  const exporters = requirePropertyRecord(config, 'exporters');
  const exporterEntry = Object.entries(exporters).find(
    ([candidate]) => candidate === exporterId,
  );
  const exporter = requireRecord(exporterEntry?.[1], 'failing exporter');
  const sendingQueue = requirePropertyRecord(exporter, 'sending_queue');
  Object.assign(exporter, {
    timeout: '30s',
    retry_on_failure: {
      enabled: true,
      initial_interval: '250ms',
      max_interval: '500ms',
      max_elapsed_time: '5s',
      multiplier: 1.5,
    },
    sending_queue: {
      ...sendingQueue,
      queue_size: 2,
      num_consumers: 1,
      block_on_overflow: false,
    },
  });
  return `${JSON.stringify(config, null, 2)}\n`;
};

const canBind = async (port: number) => {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(port, '127.0.0.1', resolve);
  });
  await new Promise<void>((resolve, reject) =>
    listener.close(error => (error == null ? resolve() : reject(error))),
  );
};

export class PipelineDeliverySnapshotLiveFixture {
  readonly server = getServer();
  readonly prefix = `clicksec-07b04-${process.pid}`;
  readonly network = `${this.prefix}-network`;
  readonly clickhouse = `${this.prefix}-clickhouse`;
  readonly ownerCollector = `${this.prefix}-owner`;
  readonly foreignCollector = `${this.prefix}-foreign`;
  readonly ownerVolume = `${this.prefix}-owner-queues`;
  readonly foreignVolume = `${this.prefix}-foreign-queues`;
  readonly evidence: {
    scenarios: Array<Record<string, unknown>>;
    scenarioCount?: number;
    [key: string]: unknown;
  } = { scenarios: [] };
  workspace = '';
  ownerMetricsPort = 0;
  ownerFailingPort = 0;
  ownerPeerPort = 0;
  foreignFailingPort = 0;
  foreignPeerPort = 0;
  clickhouseHttpPort = 0;
  owner!: Awaited<ReturnType<typeof getLoggedInAgent>>;
  pipelineId = '';
  ownerTeamId = '';
  foreignTeamId = '';
  failingRuntimeId = '';
  peerRuntimeId = '';
  ownerDefinition!: PipelineDefinition;
  failingSink!: Awaited<ReturnType<typeof createControlledOtlpSink>>;
  peerSink!: Awaited<ReturnType<typeof createControlledOtlpSink>>;
  private cleaned = false;

  query = (sql: string) =>
    run(['exec', this.clickhouse, 'clickhouse-client', '-q', sql]);

  metrics = (collector = this.ownerCollector) =>
    run(['exec', collector, 'wget', '-qO-', 'http://127.0.0.1:8888/metrics']);

  metricRows = async (
    table: 'otel_metrics_gauge' | 'otel_metrics_sum',
    teamId: string,
    runtimeId: string,
    metricName: string,
  ) => {
    const output = await this.query(
      `SELECT toString(toStartOfInterval(TimeUnix, INTERVAL 15 SECOND)) AS timestamp, argMax(Value, TimeUnix) AS value FROM default.${table} WHERE Attributes['clicksec_team_id'] = '${teamId}' AND Attributes['clicksec_runtime_id'] = '${runtimeId}' AND MetricName = '${metricName}' GROUP BY timestamp ORDER BY timestamp FORMAT JSONEachRow`,
    );
    return output.length === 0
      ? []
      : output.split('\n').map(line => {
          const parsed: unknown = JSON.parse(line);
          const row = requireRecord(parsed, 'metric row');
          const timestamp: unknown = Reflect.get(row, 'timestamp');
          if (typeof timestamp !== 'string') {
            throw new Error('Expected metric timestamp');
          }
          return {
            timestamp: new Date(`${timestamp}Z`).toISOString(),
            value: requirePropertyNumber(row, 'value'),
          };
        });
  };

  waitForRows = (
    table: 'otel_metrics_gauge' | 'otel_metrics_sum',
    teamId: string,
    runtimeId: string,
    metricName: string,
    count: number,
  ) =>
    waitFor(
      async () =>
        (await this.metricRows(table, teamId, runtimeId, metricName)).length >=
        count,
      75_000,
    );

  destination = (body: unknown, id: string) => {
    const response = requireRecord(body, 'delivery response');
    const destinations: unknown = Reflect.get(response, 'destinations');
    if (!Array.isArray(destinations)) {
      throw new Error('Expected delivery destinations');
    }
    const result = destinations.find(
      item => isRecord(item) && Reflect.get(item, 'destinationId') === id,
    );
    if (result == null) throw new Error(`Missing destination ${id}`);
    return result;
  };

  mutateEndpoint = (suffix: string) => {
    const definition = structuredClone(this.ownerDefinition);
    const failing = definition.destinations[0];
    if (failing.kind !== 'otlp-http') {
      throw new Error('Expected the failing OTLP HTTP destination');
    }
    definition.destinations[0] = {
      ...failing,
      endpoint: `${failing.endpoint}/${suffix}`,
    };
    return definition;
  };

  private startCollector = async (input: {
    name: string;
    config: string;
    volume: string;
    metricsPort: number;
    failingPort: number;
    peerPort: number;
  }) => {
    await run([
      'run',
      '-d',
      '--name',
      input.name,
      '--network',
      this.network,
      '--add-host',
      'failing-sink.example.test:host-gateway',
      '--add-host',
      'peer-sink.example.test:host-gateway',
      '-p',
      `127.0.0.1:${input.metricsPort}:8888`,
      '-p',
      `127.0.0.1:${input.failingPort}:${FAILING_SOURCE_PORT}`,
      '-p',
      `127.0.0.1:${input.peerPort}:${PEER_SOURCE_PORT}`,
      '-v',
      `${this.workspace}:/fixture:ro`,
      '-v',
      `${input.volume}:/var/lib/clicksec/queues`,
      '-e',
      'SSL_CERT_FILE=/fixture/sink.crt',
      '-e',
      'CLICKHOUSE_ENDPOINT=tcp://clickhouse:9000?dial_timeout=2s',
      '-e',
      'CLICKHOUSE_USER=default',
      '-e',
      'CLICKHOUSE_PASSWORD=',
      '-e',
      'HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE=default',
      '-e',
      'HYPERDX_OTEL_EXPORTER_TABLES_TTL=24h',
      '-e',
      'HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA=true',
      '-e',
      'HYPERDX_OTEL_EXPORTER_CLICKHOUSE_JSON_ENABLE=false',
      '-e',
      'CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT=clickhouse:9363',
      '--entrypoint',
      '/otelcontribcol',
      image,
      `--config=/fixture/${input.config}`,
    ]);
    await waitFor(async () => (await this.metrics(input.name)).length > 0);
  };

  setup = async () => {
    await this.server.start();
    this.workspace = await mkdtemp(path.join(tmpdir(), 'clicksec-07b04-'));
    await execFile('chmod', ['0755', this.workspace]);
    [
      this.clickhouseHttpPort,
      this.ownerMetricsPort,
      this.ownerFailingPort,
      this.ownerPeerPort,
      this.foreignFailingPort,
      this.foreignPeerPort,
    ] = await Promise.all(Array.from({ length: 6 }, () => availablePort()));
    const failingSinkPort = await availablePort();
    const peerSinkPort = await availablePort();
    await execFile('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      path.join(this.workspace, 'sink.key'),
      '-out',
      path.join(this.workspace, 'sink.crt'),
      '-days',
      '1',
      '-subj',
      '/CN=failing-sink.example.test',
      '-addext',
      'subjectAltName=DNS:failing-sink.example.test,DNS:peer-sink.example.test',
    ]);
    this.failingSink = await createControlledOtlpSink(
      this.workspace,
      failingSinkPort,
    );
    this.peerSink = await createControlledOtlpSink(
      this.workspace,
      peerSinkPort,
    );
    this.failingSink.setFailing(false);
    this.peerSink.setFailing(false);
    expect(
      await run([
        'image',
        'inspect',
        image,
        '--format',
        '{{.Os}}/{{.Architecture}}',
      ]),
    ).toBe('linux/amd64');
    const version = await run([
      'run',
      '--rm',
      '--entrypoint',
      '/otelcontribcol',
      image,
      '--version',
    ]);
    expect(version).toContain('version 0.167.0');
    await run(['network', 'create', this.network]);
    await run(['volume', 'create', this.ownerVolume]);
    await run(['volume', 'create', this.foreignVolume]);
    for (const volume of [this.ownerVolume, this.foreignVolume]) {
      await run([
        'run',
        '--rm',
        '--user',
        '0:0',
        '-v',
        `${volume}:/var/lib/clicksec/queues`,
        '--entrypoint',
        '/bin/sh',
        image,
        '-c',
        'chown -R 10001:10001 /var/lib/clicksec/queues && chmod 0700 /var/lib/clicksec/queues',
      ]);
    }
    await run([
      'run',
      '-d',
      '--name',
      this.clickhouse,
      '--network',
      this.network,
      '--network-alias',
      'clickhouse',
      '-p',
      `127.0.0.1:${this.clickhouseHttpPort}:8123`,
      '-e',
      'CLICKHOUSE_SKIP_USER_SETUP=1',
      clickhouseImage,
    ]);
    await waitFor(async () => (await this.query('SELECT 1')) === '1');
    await this.setupApi(failingSinkPort, peerSinkPort);
    await this.setupCollectors();
    this.evidence.architecture = 'linux/amd64';
    this.evidence.version = version;
    this.evidence.startedAt = new Date().toISOString();
  };

  private setupApi = async (failingSinkPort: number, peerSinkPort: number) => {
    this.owner = await getLoggedInAgent(this.server);
    this.ownerTeamId = this.owner.team._id.toString();
    this.foreignTeamId = (
      await Team.create({ name: '07b-04 foreign team' })
    )._id.toString();
    this.ownerDefinition = pipelineDefinition(failingSinkPort, peerSinkPort);
    this.pipelineId = (
      await this.owner.agent
        .post('/pipelines')
        .send(this.ownerDefinition)
        .expect(201)
    ).body.id;
    const connection = await Connection.create({
      team: this.ownerTeamId,
      name: '07b-04 live ClickHouse',
      host: `http://127.0.0.1:${this.clickhouseHttpPort}`,
      username: 'default',
      password: '',
    });
    await MetricSource.create({
      team: this.ownerTeamId,
      name: '07b-04 live delivery metrics',
      kind: SourceKind.Metric,
      connection: connection._id,
      from: { databaseName: 'default', tableName: '' },
      timestampValueExpression: 'TimeUnix',
      resourceAttributesExpression: 'ResourceAttributes',
      metricTables: {
        [MetricsDataType.Gauge]: 'otel_metrics_gauge',
        [MetricsDataType.Sum]: 'otel_metrics_sum',
      },
    });
    this.failingRuntimeId = destinationRuntimeIdentity({
      role: 'gateway',
      pipelineId: this.pipelineId,
      destinationId: FAILING_ID,
      destinationKind: 'otlp-http',
    }).runtimeId;
    this.peerRuntimeId = destinationRuntimeIdentity({
      role: 'gateway',
      pipelineId: this.pipelineId,
      destinationId: PEER_ID,
      destinationKind: 'otlp-http',
    }).runtimeId;
  };

  private setupCollectors = async () => {
    const compile = (teamId: string) =>
      compileCollectorConfig({
        team: {
          id: teamId,
          apiKey: '',
          collectorAuthenticationEnforced: false,
        },
        flags: {
          isAllInOneImage: false,
          isLocalAppMode: false,
          isDev: false,
          ingestionApiKey: '',
          isPromqlEnabled: false,
          enableDatadogReceiver: false,
          targetRole: 'gateway',
        },
        pipelines: [{ id: this.pipelineId, definition: this.ownerDefinition }],
        mode: 'delivery',
      });
    for (const [file, team] of [
      ['owner.json', this.ownerTeamId],
      ['foreign.json', this.foreignTeamId],
    ] as const) {
      await writeFixtureFile(
        path.join(this.workspace, file),
        boundedFailingExporter(
          compile(team).serializedConfig,
          this.failingRuntimeId,
        ),
      );
    }
    await this.startCollector({
      name: this.ownerCollector,
      config: 'owner.json',
      volume: this.ownerVolume,
      metricsPort: this.ownerMetricsPort,
      failingPort: this.ownerFailingPort,
      peerPort: this.ownerPeerPort,
    });
    await this.startCollector({
      name: this.foreignCollector,
      config: 'foreign.json',
      volume: this.foreignVolume,
      metricsPort: await availablePort(),
      failingPort: this.foreignFailingPort,
      peerPort: this.foreignPeerPort,
    });
    await waitFor(async () => {
      try {
        return (
          Number(
            await this.query(
              "SELECT count() FROM system.tables WHERE database = 'default' AND name IN ('otel_metrics_gauge', 'otel_metrics_sum')",
            ),
          ) === 2
        );
      } catch {
        return false;
      }
    });
  };

  cleanupAndAssert = async () => {
    if (!this.cleaned) {
      this.cleaned = true;
      await this.failingSink?.stop().catch(() => undefined);
      await this.peerSink?.stop().catch(() => undefined);
      await execFile('docker', [
        'rm',
        '-f',
        this.ownerCollector,
        this.foreignCollector,
        this.clickhouse,
      ]).catch(() => undefined);
      await execFile('docker', [
        'volume',
        'rm',
        this.ownerVolume,
        this.foreignVolume,
      ]).catch(() => undefined);
      await execFile('docker', ['network', 'rm', this.network]).catch(
        () => undefined,
      );
      if (this.workspace !== '')
        await rm(this.workspace, { recursive: true, force: true });
    }
    await this.server.clearDBs();
    await this.server.stop();
    for (const [kind, target] of [
      ['container', this.ownerCollector],
      ['container', this.foreignCollector],
      ['container', this.clickhouse],
      ['volume', this.ownerVolume],
      ['volume', this.foreignVolume],
      ['network', this.network],
    ] as const) {
      await expect(
        execFile('docker', [kind, 'inspect', target]),
      ).rejects.toThrow();
    }
    await expect(access(this.workspace)).rejects.toThrow();
    await canBind(this.ownerMetricsPort);
    await canBind(this.ownerFailingPort);
    await canBind(this.ownerPeerPort);
    this.evidence.cleanup = {
      containers: 3,
      volumes: 2,
      networks: 1,
      tempDirectories: 1,
      hostListeners: 3,
      status: 'clean',
    };
    this.evidence.completedAt = new Date().toISOString();
    process.stdout.write(`07b04-live ${JSON.stringify(this.evidence)}\n`);
  };
}
