import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  availablePort,
  clickhouseImage,
  compiledDestinationRuntimeId,
  execFile,
  image,
  otlpId,
  run,
  sendSyslog,
  waitFor,
  writeFixtureFile,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import {
  collectorMetrics,
  createCertificate,
  createOtlpSink,
  exactConvergence,
  nonOtlpId,
  numberedIds,
  queueDefinition,
  queueDiskKiB,
  queueMetric,
  volumeIdentity,
} from '@/__tests__/pipelineQueueDurabilityLiveTestUtils';
import { compileCollectorConfig } from '@/pipelines/compiler';

const liveIt =
  process.env.CLICKSEC_PIPELINE_DELIVERY_LIVE === '1' ? it : it.skip;

const sendAll = async (port: number, ids: string[]) => {
  for (let offset = 0; offset < ids.length; offset += 32) {
    await Promise.all(
      ids.slice(offset, offset + 32).map(id => sendSyslog(port, id)),
    );
  }
};

export const registerQueueDurabilityLiveTest = () => {
  liveIt(
    'survives graceful restart and hard kill, then drains bounded queues',
    async () => {
      expect(process.platform).toBe('linux');
      expect(process.arch).toBe('x64');
      const prefix = `clicksec-07b03-${process.pid}`;
      const network = `${prefix}-network`;
      const volume = `${prefix}-edge-queues`;
      const clickhouse = `${prefix}-clickhouse`;
      const collector = `${prefix}-collector`;
      const workspace = await mkdtemp(path.join(tmpdir(), 'clicksec-07b03-'));
      const sinkPort = await availablePort();
      const syslogPort = await availablePort();
      let sink: Awaited<ReturnType<typeof createOtlpSink>> | undefined;
      let cleaned = false;
      let stage = 'setup';
      const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        await sink?.stop().catch(() => undefined);
        await execFile('docker', ['rm', '-f', collector, clickhouse]).catch(
          () => undefined,
        );
        await execFile('docker', ['volume', 'rm', volume]).catch(
          () => undefined,
        );
        await execFile('docker', ['network', 'rm', network]).catch(
          () => undefined,
        );
        await rm(workspace, { recursive: true, force: true });
      };

      try {
        await execFile('chmod', ['0755', workspace]);
        await createCertificate(workspace);
        sink = await createOtlpSink(workspace, sinkPort);
        stage = 'image identity';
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
            id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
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
            { id: 'queue-live', definition: queueDefinition(sinkPort) },
          ],
          mode: 'delivery',
        });
        const exporterIds = {
          nonOtlp: compiledDestinationRuntimeId(compiled, nonOtlpId),
          otlp: compiledDestinationRuntimeId(compiled, otlpId),
        };
        await writeFixtureFile(
          path.join(workspace, 'collector.json'),
          compiled.serializedConfig,
        );
        await run(['network', 'create', network]);
        await run(['volume', 'create', volume]);
        stage = 'volume permission';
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
        stage = 'clickhouse startup';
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
        stage = 'collector startup';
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
        await waitFor(
          async () => (await collectorMetrics(collector)).length > 0,
        );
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

        stage = 'warm delivery';
        const warm = 'CLICKSEC-07B03-WARM-0001';
        await sendSyslog(syslogPort, warm);
        await waitFor(
          async () =>
            (sink?.received.otlp.some(body =>
              body.includes(Buffer.from(warm)),
            ) ??
              false) &&
            (sink?.received.nonOtlp.some(body =>
              body.includes(Buffer.from(warm)),
            ) ??
              false),
        );

        const snapshots = new Map<string, unknown>();
        const capture = async (name: string) => {
          const metrics = await collectorMetrics(collector);
          const snapshot = {
            nonOtlpCapacity: queueMetric(
              metrics,
              'otelcol_exporter_queue_capacity',
              exporterIds.nonOtlp,
            ),
            nonOtlpSize: queueMetric(
              metrics,
              'otelcol_exporter_queue_size',
              exporterIds.nonOtlp,
            ),
            diskKiB: await queueDiskKiB(collector),
            otlpCapacity: queueMetric(
              metrics,
              'otelcol_exporter_queue_capacity',
              exporterIds.otlp,
            ),
            otlpSize: queueMetric(
              metrics,
              'otelcol_exporter_queue_size',
              exporterIds.otlp,
            ),
          };
          snapshots.set(name, snapshot);
          return snapshot;
        };
        const outage = async () => {
          await sink?.stop();
        };
        const restore = async () => {
          await sink?.start();
        };

        stage = 'graceful outage';
        const gracefulIds = numberedIds('GRACEFUL', 24);
        await outage();
        stage = 'graceful enqueue';
        await sendAll(syslogPort, gracefulIds);
        await waitFor(async () => {
          const observed = await capture('gracefulBefore');
          return observed.nonOtlpSize > 0 && observed.otlpSize > 0;
        });
        const identityBefore = await volumeIdentity(collector);
        stage = 'graceful restart';
        await run(['stop', '--time', '30', collector]);
        await run(['start', collector]);
        await waitFor(
          async () => (await collectorMetrics(collector)).length > 0,
        );
        const identityAfterGraceful = await volumeIdentity(collector);
        expect(identityAfterGraceful).toBe(identityBefore);
        await capture('gracefulAfter');
        stage = 'graceful drain';
        await restore();
        const graceful = await exactConvergence({
          ids: gracefulIds,
          nonOtlpReceived: sink.received.nonOtlp,
          otlpReceived: sink.received.otlp,
        });
        expect(graceful.losses).toEqual([]);

        stage = 'hard outage';
        const hardIds = numberedIds('HARD', 24);
        await outage();
        stage = 'hard enqueue';
        await sendAll(syslogPort, hardIds);
        await waitFor(async () => {
          const observed = await capture('hardBefore');
          return observed.nonOtlpSize > 0 && observed.otlpSize > 0;
        });
        stage = 'hard restart';
        await run(['kill', '--signal=KILL', collector]);
        await run(['start', collector]);
        await waitFor(
          async () => (await collectorMetrics(collector)).length > 0,
        );
        const identityAfterHard = await volumeIdentity(collector);
        expect(identityAfterHard).toBe(identityBefore);
        await capture('hardAfter');
        stage = 'hard drain';
        await restore();
        const hard = await exactConvergence({
          ids: hardIds,
          nonOtlpReceived: sink.received.nonOtlp,
          otlpReceived: sink.received.otlp,
        });
        expect(hard.losses).toEqual([]);

        stage = 'capacity outage';
        const capacityIds = numberedIds('CAPACITY', 1200);
        await outage();
        stage = 'capacity enqueue';
        const capacitySend = sendAll(syslogPort, capacityIds);
        const backpressureObserved = await Promise.race([
          capacitySend.then(() => false),
          new Promise<true>(resolve => setTimeout(() => resolve(true), 2000)),
        ]);
        expect(backpressureObserved).toBe(true);
        let capacityObserved = await capture('capacity');
        await waitFor(async () => {
          capacityObserved = await capture('capacity');
          return (
            Math.max(capacityObserved.nonOtlpSize, capacityObserved.otlpSize) >=
            900
          );
        }, 60_000);
        expect(capacityObserved.nonOtlpCapacity).toBe(1000);
        expect(capacityObserved.otlpCapacity).toBe(1000);
        expect(
          Math.max(capacityObserved.nonOtlpSize, capacityObserved.otlpSize),
        ).toBeGreaterThanOrEqual(900);
        stage = 'capacity drain';
        await restore();
        await capacitySend;
        const capacity = await exactConvergence({
          ids: capacityIds,
          nonOtlpReceived: sink.received.nonOtlp,
          otlpReceived: sink.received.otlp,
        });
        expect(capacity.losses).toEqual([]);
        await waitFor(async () => {
          const observed = await capture('drained');
          return observed.nonOtlpSize === 0 && observed.otlpSize === 0;
        });

        const evidence = {
          architecture,
          version,
          volume: {
            before: identityBefore,
            afterGraceful: identityAfterGraceful,
            afterHard: identityAfterHard,
          },
          snapshots: Object.fromEntries(snapshots),
          graceful: {
            firstId: gracefulIds[0],
            idCount: gracefulIds.length,
            lastId: gracefulIds.at(-1),
            duplicates: graceful.duplicates,
            losses: graceful.losses,
          },
          hard: {
            firstId: hardIds[0],
            idCount: hardIds.length,
            lastId: hardIds.at(-1),
            duplicates: hard.duplicates,
            losses: hard.losses,
          },
          capacity: {
            backpressureObserved,
            firstId: capacityIds[0],
            idCount: capacityIds.length,
            lastId: capacityIds.at(-1),
            duplicates: capacity.duplicates,
            losses: capacity.losses,
          },
        };
        process.stdout.write(`07b03-live ${JSON.stringify(evidence)}\n`);

        stage = 'cleanup proof';
        await cleanup();
        await expect(
          execFile('docker', ['volume', 'inspect', volume]),
        ).rejects.toThrow();
        await expect(
          execFile('docker', ['network', 'inspect', network]),
        ).rejects.toThrow();
      } catch (error) {
        throw new Error(
          `07b-03 live failure during ${stage}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      } finally {
        await cleanup();
      }
    },
    300_000,
  );
};
