import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  availablePort,
  clickhouseImage,
  compiledDestinationRuntimeId,
  definition,
  execFile,
  image,
  otlpId,
  run,
  sendSyslog,
  waitFor,
  writeFixtureFile,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { createCertificate } from '@/__tests__/pipelineQueueDurabilityLiveTestUtils';
import {
  acceptedIds,
  boundedScratchConfig,
  createControlledOtlpSink,
  markerAttemptTimes,
  metricValue,
} from '@/__tests__/pipelineRetryOverflowLiveTestUtils';
import { compileCollectorConfig } from '@/pipelines/compiler';

const liveIt =
  process.env.CLICKSEC_PIPELINE_DELIVERY_LIVE === '1' ? it : it.skip;

const numberedIds = (count: number) =>
  Array.from(
    { length: count },
    (_, index) =>
      `CLICKSEC-07B05-OVERFLOW-${String(index + 1).padStart(4, '0')}`,
  );

export const registerRetryOverflowLiveTest = () => {
  liveIt(
    'proves finite retries, independent healthy delivery, overflow loss, restore, and drain',
    async () => {
      expect(process.platform).toBe('linux');
      expect(process.arch).toBe('x64');
      const prefix = `clicksec-07b05-${process.pid}`;
      const network = `${prefix}-network`;
      const volume = `${prefix}-queues`;
      const clickhouse = `${prefix}-clickhouse`;
      const collector = `${prefix}-collector`;
      const workspace = await mkdtemp(path.join(tmpdir(), 'clicksec-07b05-'));
      const sinkPort = await availablePort();
      const syslogPort = await availablePort();
      let sink: Awaited<ReturnType<typeof createControlledOtlpSink>>;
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
        sink = await createControlledOtlpSink(workspace, sinkPort);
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
            id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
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
            { id: 'retry-overflow-live', definition: definition(sinkPort) },
          ],
          mode: 'delivery',
        });
        const exporterId = compiledDestinationRuntimeId(compiled, otlpId);
        await writeFixtureFile(
          path.join(workspace, 'collector.json'),
          boundedScratchConfig(compiled.serializedConfig, exporterId),
        );
        await run(['network', 'create', network]);
        await run(['volume', 'create', volume]);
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
          'chown 10001:10001 /var/lib/clicksec/queues && chmod 0700 /var/lib/clicksec/queues',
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
          '-v',
          `${workspace}:/fixture:ro`,
          '-v',
          `${volume}:/var/lib/clicksec/queues`,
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
        const metrics = () =>
          run([
            'exec',
            collector,
            'wget',
            '-qO-',
            'http://127.0.0.1:8888/metrics',
          ]);
        await waitFor(async () => (await metrics()).length > 0);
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
        const healthyBodies = () =>
          run([
            'exec',
            clickhouse,
            'clickhouse-client',
            '-q',
            "SELECT Body FROM default.otel_logs WHERE position(Body, 'CLICKSEC-07B05-') > 0 FORMAT TSVRaw",
          ]);

        stage = 'bounded terminal retry';
        const terminalId = 'CLICKSEC-07B05-TERMINAL-0001';
        const failedBefore = metricValue(
          await metrics(),
          'otelcol_exporter_send_failed_log_records',
          exporterId,
        );
        await sendSyslog(syslogPort, terminalId);
        await waitFor(async () => (await healthyBodies()).includes(terminalId));
        let inFlightMaximum = 0;
        await waitFor(async () => {
          inFlightMaximum = Math.max(
            inFlightMaximum,
            metricValue(
              await metrics(),
              'otelcol_exporter_in_flight_requests',
              exporterId,
              'logs',
            ),
          );
          return inFlightMaximum > 0;
        });
        let failedAfter = failedBefore;
        await waitFor(async () => {
          failedAfter = metricValue(
            await metrics(),
            'otelcol_exporter_send_failed_log_records',
            exporterId,
          );
          return failedAfter > failedBefore;
        }, 15_000);
        const terminalTimes = markerAttemptTimes(sink.attempts, terminalId);
        expect(terminalTimes.length).toBeGreaterThanOrEqual(3);
        expect(terminalTimes.at(-1)! - terminalTimes[0]).toBeGreaterThan(3_000);
        expect(terminalTimes.at(-1)! - terminalTimes[0]).toBeLessThan(8_000);
        expect(acceptedIds(sink.attempts, [terminalId])).toEqual([]);

        stage = 'overflow and independent healthy sink';
        sink.setFailing(false);
        await waitFor(
          async () =>
            metricValue(
              await metrics(),
              'otelcol_exporter_queue_size',
              exporterId,
            ) === 0,
        );
        sink.setFailing(true);
        sink.setHolding(true);
        const overflowIds = numberedIds(40);
        const enqueueBefore = metricValue(
          await metrics(),
          'otelcol_exporter_enqueue_failed_log_records',
          exporterId,
        );
        let capacity = 0;
        let queueSizeAtCapacity = 0;
        let inFlightAtCapacity = 0;
        let enqueueAfter = enqueueBefore;
        await sendSyslog(syslogPort, overflowIds[0]);
        await waitFor(async () => {
          const snapshot = await metrics();
          capacity = metricValue(
            snapshot,
            'otelcol_exporter_queue_capacity',
            exporterId,
          );
          queueSizeAtCapacity = metricValue(
            snapshot,
            'otelcol_exporter_queue_size',
            exporterId,
          );
          inFlightAtCapacity = metricValue(
            snapshot,
            'otelcol_exporter_in_flight_requests',
            exporterId,
            'logs',
          );
          return queueSizeAtCapacity + inFlightAtCapacity >= capacity;
        });
        await Promise.all(
          overflowIds.slice(1).map(id => sendSyslog(syslogPort, id)),
        );
        await waitFor(async () => {
          const snapshot = await metrics();
          capacity = metricValue(
            snapshot,
            'otelcol_exporter_queue_capacity',
            exporterId,
          );
          enqueueAfter = metricValue(
            snapshot,
            'otelcol_exporter_enqueue_failed_log_records',
            exporterId,
          );
          return (
            queueSizeAtCapacity + inFlightAtCapacity >= capacity &&
            enqueueAfter > enqueueBefore
          );
        });
        sink.setFailing(false);
        sink.releaseHeld(503);
        await waitFor(async () => {
          const bodies = await healthyBodies();
          return overflowIds.every(id => bodies.includes(id));
        });
        await waitFor(
          async () =>
            metricValue(
              await metrics(),
              'otelcol_exporter_queue_size',
              exporterId,
            ) === 0,
        );
        const accepted = acceptedIds(sink.attempts, overflowIds);
        const knownLostIds = overflowIds.filter(id => !accepted.includes(id));
        // Above, refusals were still being counted. Everything has settled now.
        enqueueAfter = metricValue(
          await metrics(),
          'otelcol_exporter_enqueue_failed_log_records',
          exporterId,
        );
        const enqueueDrops = enqueueAfter - enqueueBefore;
        expect(capacity).toBe(2);
        expect(queueSizeAtCapacity + inFlightAtCapacity).toBe(capacity);
        expect(enqueueDrops).toBeGreaterThan(0);
        expect(knownLostIds).toHaveLength(enqueueDrops);

        const collectorLogs = await execFile('docker', ['logs', collector], {
          maxBuffer: 4 * 1024 * 1024,
        });
        const logs = `${collectorLogs.stdout}\n${collectorLogs.stderr}`;
        const retryLogCount = logs
          .split('\n')
          .filter(line => line.includes('Will retry the request')).length;
        const terminalLogObserved = logs.includes(
          'Exporting failed. Dropping data.',
        );
        expect(terminalLogObserved).toBe(true);
        expect(logs).not.toMatch(/authorization|bearer|api[_-]?key/i);
        const retryIntervalsMs: number[] = [];
        let previousAttempt = terminalTimes.at(0);
        for (const attempt of terminalTimes.slice(1)) {
          if (previousAttempt != null) {
            retryIntervalsMs.push(attempt - previousAttempt);
          }
          previousAttempt = attempt;
        }
        process.stdout.write(
          `07b05-live ${JSON.stringify({
            architecture,
            version,
            policy: {
              initialInterval: '250ms',
              maxInterval: '500ms',
              maxElapsedTime: '5s',
              multiplier: 1.5,
              timeout: '30s',
              consumers: 1,
              capacity,
              blockOnOverflow: false,
              scope: 'bounded overflow proof fixture',
            },
            terminal: {
              fixtureId: terminalId,
              attempts: terminalTimes.length,
              retryIntervalsMs,
              inFlightMaximum,
              sendFailedDelta: failedAfter - failedBefore,
              terminalLogObserved,
              truth: 'observable-terminal-result',
              droppedLabel: false,
            },
            overflow: {
              firstId: overflowIds[0],
              lastId: overflowIds.at(-1),
              fixtureCount: overflowIds.length,
              queueSizeAtCapacity,
              inFlightAtCapacity,
              enqueueFailedDelta: enqueueDrops,
              knownLostIds,
              healthySinkIdCount: overflowIds.length,
              externalAcceptedIdCount: accepted.length,
            },
            restoredQueueSize: 0,
            retryLogCount,
            retryAttemptsObserved: terminalTimes.length - 1,
            payloadRecoverable: false,
            genericPayloadDlq: false,
          })}\n`,
        );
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
          `07b-05 live failure during ${stage}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      } finally {
        await cleanup();
      }
    },
    180_000,
  );
};
