import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  availablePort,
  clickhouseImage,
  definition,
  execFile,
  image,
  otlpId,
  run,
  sendSyslog,
  waitFor,
  writeFixtureFile,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { registerQueueDurabilityLiveTest } from '@/__tests__/pipelineQueueDurabilityLive';
import { registerRetryOverflowLiveTest } from '@/__tests__/pipelineRetryOverflowLive';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { destinationRuntimeIdentity } from '@/pipelines/destinationRuntimeIdentity';

const liveDescribe =
  process.env.CLICKSEC_PIPELINE_DELIVERY_LIVE === '1'
    ? describe
    : describe.skip;
liveDescribe('07b-02 exact amd64 multi-destination tracer', () => {
  jest.setTimeout(180_000);

  it('keeps ClickHouse accepting while external OTLP fails and reports partial', async () => {
    expect(process.platform).toBe('linux');
    expect(process.arch).toBe('x64');
    const prefix = `clicksec-07b02-${process.pid}`;
    const network = `${prefix}-network`;
    const volume = `${prefix}-edge-queues`;
    const clickhouse = `${prefix}-clickhouse`;
    const collector = `${prefix}-collector`;
    const workspace = await mkdtemp(path.join(tmpdir(), 'clicksec-07b02-'));
    await execFile('chmod', ['0755', workspace]);
    const sinkPort = await availablePort();
    const syslogPort = await availablePort();
    const received: Buffer[] = [];
    const sinkClosed = false;
    let sinkRejecting = false;
    let networkCreated = false;
    let volumeCreated = false;
    let sink: ReturnType<typeof createHttpsServer> | undefined;
    try {
      const architecture = await run([
        'image',
        'inspect',
        image,
        '--format',
        '{{.Os}}/{{.Architecture}}',
      ]);
      expect(architecture).toBe('linux/amd64');
      await execFile('openssl', [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        path.join(workspace, 'sink.key'),
        '-out',
        path.join(workspace, 'sink.crt'),
        '-days',
        '1',
        '-subj',
        '/CN=otlp-sink.example.test',
        '-addext',
        'subjectAltName=DNS:otlp-sink.example.test',
      ]);
      sink = createHttpsServer(
        {
          key: (
            await execFile('openssl', [
              'pkey',
              '-in',
              path.join(workspace, 'sink.key'),
            ])
          ).stdout,
          cert: (
            await execFile('openssl', [
              'x509',
              '-in',
              path.join(workspace, 'sink.crt'),
            ])
          ).stdout,
        },
        (request, response) => {
          const chunks: Buffer[] = [];
          request.on('data', chunk => chunks.push(Buffer.from(chunk)));
          request.on('end', () => {
            const body = Buffer.concat(chunks);
            if (sinkRejecting) {
              response.writeHead(400, {
                'content-type': 'application/x-protobuf',
              });
              response.end();
              return;
            }
            received.push(
              request.headers['content-encoding'] === 'gzip'
                ? gunzipSync(body)
                : body,
            );
            response.writeHead(200, {
              'content-type': 'application/x-protobuf',
            });
            response.end();
          });
        },
      );
      await new Promise<void>((resolve, reject) => {
        sink?.once('error', reject);
        sink?.listen(sinkPort, '0.0.0.0', resolve);
      });

      const compiled = compileCollectorConfig({
        team: {
          id: 'phase-8-live-delivery-team',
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
        pipelines: [{ id: 'live-fanout', definition: definition(sinkPort) }],
        mode: 'delivery',
      });
      const configPath = path.join(workspace, 'collector.json');
      await writeFixtureFile(configPath, compiled.serializedConfig);
      await run(['network', 'create', network]);
      networkCreated = true;
      await run(['volume', 'create', volume]);
      volumeCreated = true;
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

      const collectorFixtureArgs = [
        '--network',
        network,
        '--add-host',
        'otlp-sink.example.test:host-gateway',
        '-v',
        `${workspace}:/fixture:ro`,
        '-v',
        `${volume}:/var/lib/clicksec/queues/edge`,
        '-e',
        'SSL_CERT_FILE=/fixture/sink.crt',
        '-e',
        'CLICKHOUSE_ENDPOINT=tcp://clickhouse:9000?dial_timeout=10s',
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
      ];
      await run([
        'run',
        '--rm',
        ...collectorFixtureArgs,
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
        ...collectorFixtureArgs,
        image,
        '--config=/fixture/collector.json',
      ]);
      const collectorMetrics = () =>
        run([
          'exec',
          collector,
          'wget',
          '-qO-',
          'http://127.0.0.1:8888/metrics',
        ]);
      await waitFor(async () => {
        const metrics = await collectorMetrics();
        return metrics.length > 0;
      });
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

      const clickhouseCount = async (marker: string) =>
        Number(
          await run([
            'exec',
            clickhouse,
            'clickhouse-client',
            '-q',
            `SELECT count() FROM default.otel_logs WHERE position(Body, '${marker}') > 0`,
          ]),
        );
      const first = 'CLICKSEC-07B02-CONCURRENT';
      await waitFor(async () => {
        await sendSyslog(syslogPort, first);
        return true;
      });
      await waitFor(async () => (await clickhouseCount(first)) >= 1, 45_000);
      await waitFor(async () =>
        received.some(body => body.includes(Buffer.from(first))),
      );

      sinkRejecting = true;
      const second = 'CLICKSEC-07B02-OTLP-DOWN';
      await sendSyslog(syslogPort, second);
      await waitFor(async () => (await clickhouseCount(second)) >= 1);
      let sendFailures = 0;
      const otlpRuntimeId = destinationRuntimeIdentity({
        role: 'edge',
        pipelineId: 'live-fanout',
        destinationId: otlpId,
        destinationKind: 'otlp-http',
      }).runtimeId;
      await waitFor(async () => {
        const metrics = await collectorMetrics();
        const failureLine = metrics
          .split('\n')
          .find(
            line =>
              line.startsWith('otelcol_exporter_send_failed_log_records{') &&
              line.includes(`exporter="${otlpRuntimeId}"`),
          );
        sendFailures = Number(failureLine?.trim().split(/\s+/).at(-1) ?? 0);
        return sendFailures > 0;
      }, 45_000);
      const status =
        (await clickhouseCount(second)) >= 1 && sendFailures > 0
          ? 'partial'
          : 'healthy';
      expect(status).toBe('partial');
      expect(received.some(body => body.includes(Buffer.from(second)))).toBe(
        false,
      );

      const evidence = {
        architecture,
        componentHash: createHash('sha256')
          .update(JSON.stringify(compiled.requiredComponents))
          .digest('hex'),
        configHash: createHash('sha256')
          .update(compiled.serializedConfig)
          .digest('hex'),
        definitionHash: compiled.meta.definitionHash,
        firstClickHouseCount: await clickhouseCount(first),
        otlpAcceptedRequests: received.length,
        secondClickHouseCount: await clickhouseCount(second),
        sendFailures,
        status,
      };
      process.stdout.write(`07b02-live ${JSON.stringify(evidence)}\n`);
    } finally {
      if (sink != null && !sinkClosed) {
        sink.closeAllConnections();
        await new Promise<void>(resolve => sink?.close(() => resolve()));
      }
      await execFile('docker', ['rm', '-f', collector, clickhouse]).catch(
        () => undefined,
      );
      if (volumeCreated) {
        await execFile('docker', ['volume', 'rm', volume]).catch(
          () => undefined,
        );
      }
      if (networkCreated) {
        await execFile('docker', ['network', 'rm', network]).catch(
          () => undefined,
        );
      }
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe('07b-03 exact amd64 persistent queue durability', () => {
  registerQueueDurabilityLiveTest();
});

describe('07b-05 exact amd64 retry and overflow truth', () => {
  registerRetryOverflowLiveTest();
});
