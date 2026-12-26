import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  availablePort,
  clickhouseImage,
  execFile,
  image,
  run,
  waitFor,
  writeFixtureFile,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import {
  collectorMetrics,
  removeThreeSinkResources,
  type ThreeSinkFixture,
} from '@/__tests__/pipelineThreeSinkLiveResources';
import {
  createCertificate,
  createExternalSink,
  threeSinkDefinition,
} from '@/__tests__/pipelineThreeSinkLiveTestUtils';
import { compileCollectorConfig } from '@/pipelines/compiler';

type ExternalSink = Awaited<ReturnType<typeof createExternalSink>>;

export type { ThreeSinkFixture } from '@/__tests__/pipelineThreeSinkLiveResources';

export const startThreeSinkFixture = async (): Promise<ThreeSinkFixture> => {
  const prefix = `clicksec-07b08-${process.pid}`;
  const network = `${prefix}-network`;
  const volume = `${prefix}-edge-queues`;
  const clickhouse = `${prefix}-clickhouse`;
  const collector = `${prefix}-collector`;
  const workspace = await mkdtemp(path.join(tmpdir(), 'clicksec-07b08-'));
  const otlpPort = await availablePort();
  const splunkPort = await availablePort();
  const syslogPort = await availablePort();
  let otlpSink: ExternalSink | undefined;
  let splunkSink: ExternalSink | undefined;
  try {
    await execFile('chmod', ['0755', workspace]);
    await createCertificate(workspace);
    otlpSink = await createExternalSink(workspace, otlpPort, 'otlp');
    splunkSink = await createExternalSink(workspace, splunkPort, 'splunk');
    const architecture = await run([
      'image',
      'inspect',
      image,
      '--format',
      '{{.Os}}/{{.Architecture}}',
    ]);
    const version = await run([
      'run',
      '--rm',
      '--entrypoint',
      '/otelcontribcol',
      image,
      '--version',
    ]);
    expect(architecture).toBe('linux/amd64');
    expect(version).toContain('version 0.167.0');
    const compiled = compileCollectorConfig({
      team: {
        id: 'cccccccccccccccccccccccc',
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
        targetRole: 'edge',
      },
      pipelines: [
        {
          id: 'three-sink-live',
          definition: threeSinkDefinition(otlpPort, splunkPort),
        },
      ],
      mode: 'delivery',
    });
    await writeFixtureFile(
      path.join(workspace, 'collector.json'),
      compiled.serializedConfig,
    );
    await run(['network', 'create', network]);
    await run(['volume', 'create', volume]);
    await run([
      'run',
      '--rm',
      '--user',
      '0:0',
      '-v',
      `${volume}:/var/lib/clicksec/queues/edge`,
      '--entrypoint',
      '/bin/sh',
      image,
      '-c',
      'chown 10001:10001 /var/lib/clicksec/queues/edge && chmod 0700 /var/lib/clicksec/queues/edge',
    ]);
    await run([
      'run',
      '-d',
      '--name',
      clickhouse,
      '--network',
      network,
      '--network-alias',
      'clickhouse',
      '-e',
      'CLICKHOUSE_SKIP_USER_SETUP=1',
      clickhouseImage,
    ]);
    await waitFor(async () => {
      try {
        return (
          (await run([
            'exec',
            clickhouse,
            'clickhouse-client',
            '-q',
            'SELECT 1',
          ])) === '1'
        );
      } catch {
        return false;
      }
    });
    const fixtureArgs = [
      '--network',
      network,
      '--add-host',
      'otlp-sink.example.test:host-gateway',
      '--add-host',
      'splunk-sink.example.test:host-gateway',
      '-v',
      `${workspace}:/fixture:ro`,
      '-v',
      `${volume}:/var/lib/clicksec/queues/edge`,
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
      '-e',
      'CLICKSEC_SPLUNK_TOKEN=clicksec-live-splunk-token',
      '--entrypoint',
      '/otelcontribcol',
    ];
    await run([
      'run',
      '--rm',
      ...fixtureArgs,
      image,
      'validate',
      '--config=/fixture/collector.json',
    ]);
    await run([
      'run',
      '-d',
      '--name',
      collector,
      '-p',
      `127.0.0.1:${syslogPort}:5514`,
      ...fixtureArgs,
      image,
      '--config=/fixture/collector.json',
    ]);
    await waitFor(async () => (await collectorMetrics(collector)).length > 0);
    await waitFor(async () => {
      await run([
        'exec',
        collector,
        'busybox',
        'nc',
        '-z',
        '-w',
        '1',
        '127.0.0.1',
        '5514',
      ]);
      return true;
    });
    return {
      architecture,
      clickhouse,
      collector,
      componentHash: createHash('sha256')
        .update(JSON.stringify(compiled.requiredComponents))
        .digest('hex'),
      configHash: createHash('sha256')
        .update(compiled.serializedConfig)
        .digest('hex'),
      definitionHash: compiled.meta.definitionHash,
      network,
      otlpPort,
      otlpSink,
      prefix,
      splunkPort,
      splunkSink,
      syslogPort,
      version,
      volume,
      workspace,
    };
  } catch (error) {
    await removeThreeSinkResources({
      clickhouse,
      collector,
      network,
      otlpSink,
      splunkSink,
      volume,
      workspace,
    });
    throw error;
  }
};
