import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { z } from 'zod';

import {
  availablePort,
  waitFor,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { createKafkaFixture } from '@/pipelines/__tests__/kafkaDestinationLiveFixture';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';
import { metadataPayloads } from '@/pipelines/testSupport/managedReplayMetadataPayloads';

const binary = process.env.CLICKSEC_KAFKA_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const run = promisify(execFile);

const waitForPort = (port: number) =>
  waitFor(
    () =>
      new Promise<boolean>(done => {
        const socket = connect(port, '127.0.0.1');
        socket.once('connect', () => {
          socket.destroy();
          done(true);
        });
        socket.once('error', () => done(false));
      }),
    10_000,
  );

const send = (
  port: number,
  signal: 'logs' | 'metrics' | 'traces',
  body: unknown,
) =>
  new Promise<void>((done, reject) => {
    const bytes = JSON.stringify(body);
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: `/v1/${signal}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(bytes),
        },
      },
      response => {
        response.resume();
        response.once('end', () =>
          response.statusCode === 200
            ? done()
            : reject(
                new Error(`${signal} ingress returned ${response.statusCode}`),
              ),
        );
      },
    );
    req.once('error', reject);
    req.end(bytes);
  });

live('compiled Kafka per-signal delivery on the source-bound Collector', () => {
  it('delivers exact logs, metrics and traces through TLS/SASL to separate topics', async () => {
    jest.useRealTimers();
    const directory = await mkdtemp(join(tmpdir(), 'clicksec-kafka-signals-'));
    const sourcePort = await availablePort();
    const brokerPort = await availablePort();
    const kafka = await createKafkaFixture(directory, brokerPort);
    const configPath = join(directory, 'collector.json');
    const markers = {
      logs: 'CLICKSEC-KAFKA-SIGNAL-LOG',
      metrics: 'clicksec.kafka.signal.metric',
      traces: 'CLICKSEC-KAFKA-SIGNAL-TRACE',
    };
    let child: ReturnType<typeof spawn> | undefined;
    let diagnostics = '';
    try {
      const definition = parsePipelineDefinition({
        schemaVersion: 1,
        version: 1,
        name: 'Kafka signal proof',
        enabled: true,
        target: { role: 'edge' },
        sources: [{ name: 'input', kind: 'otlp' }],
        processors: [{ preset: 'batch-memory' }],
        routes: [{ from: 'input', to: 'remote' }],
        destinations: [
          {
            destinationId: '60000000-0000-4000-8000-000000000006',
            name: 'remote',
            kind: 'kafka',
            brokers: [`tls://broker.example.test:${brokerPort}`],
            topics: {
              logs: kafka.topic,
              metrics: kafka.metricTopic,
              traces: kafka.traceTopic,
            },
            sasl: {
              mechanism: 'plain',
              username: 'collector',
              password: {
                secretRef: { kind: 'env', name: 'CLICKSEC_KAFKA_PASSWORD' },
              },
            },
            enabled: true,
            signals: ['logs', 'metrics', 'traces'],
          },
        ],
      });
      const compiled = compileCollectorConfig({
        mode: 'delivery',
        team: {
          id: '507f1f77bcf86cd799439011',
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
        pipelines: [{ id: 'kafka-signals', definition }],
      });
      const signals = ['logs', 'metrics', 'traces'] as const;
      const exporterIds = signals.map(signal => {
        const pipeline =
          compiled.config.service.pipelines[`${signal}/pipe-kafka-signals`];
        if (pipeline == null || pipeline.exporters.length !== 1)
          throw new Error(`Missing compiled ${signal} pipeline`);
        return pipeline.exporters[0];
      });
      expect(new Set(exporterIds).size).toBe(1);
      const exporterId = exporterIds[0];
      const exporter = new Map(
        Object.entries(compiled.config.exporters ?? {}),
      ).get(exporterId);
      const kafkaExporter = z
        .object({
          brokers: z.array(z.string()),
          tls: z.object({ insecure: z.literal(false) }).passthrough(),
          auth: z.object({
            sasl: z.object({
              mechanism: z.literal('PLAIN'),
              username: z.literal('collector'),
              password: z.literal('${env:CLICKSEC_KAFKA_PASSWORD}'),
            }),
          }),
          sending_queue: z.object({ storage: z.string() }).passthrough(),
        })
        .passthrough()
        .parse(exporter);
      expect(kafkaExporter.brokers).toEqual([
        `broker.example.test:${brokerPort}`,
      ]);
      const storageId = kafkaExporter.sending_queue.storage;
      const storage = new Map(
        Object.entries(compiled.config.extensions ?? {}),
      ).get(storageId);
      if (storage == null) throw new Error('Missing Kafka queue storage');
      await writeConfinedFile(
        directory,
        configPath,
        JSON.stringify({
          receivers: {
            otlp: {
              protocols: { http: { endpoint: `127.0.0.1:${sourcePort}` } },
            },
          },
          extensions: {
            [storageId]: { ...storage, directory: join(directory, 'queue') },
          },
          exporters: {
            [exporterId]: {
              ...kafkaExporter,
              brokers: [`127.0.0.1:${brokerPort}`],
              tls: { ...kafkaExporter.tls, ca_file: kafka.cert },
            },
          },
          service: {
            telemetry: { metrics: { level: 'none', readers: [] } },
            extensions: [storageId],
            pipelines: Object.fromEntries(
              signals.map(signal => [
                signal,
                { receivers: ['otlp'], exporters: [exporterId] },
              ]),
            ),
          },
        }),
      );
      await kafka.start();
      const env = {
        PATH: process.env.PATH ?? '',
        CLICKSEC_KAFKA_PASSWORD: kafka.password,
      };
      await run(resolve(binary!), ['validate', `--config=file:${configPath}`], {
        env,
        timeout: 10_000,
      });
      child = spawn(resolve(binary!), [`--config=file:${configPath}`], {
        cwd: directory,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      for (const stream of [child.stdout, child.stderr])
        stream?.on('data', (chunk: Buffer) => {
          diagnostics = `${diagnostics}${chunk.toString()}`.slice(-4096);
        });
      await waitForPort(sourcePort);
      const logs = structuredClone(metadataPayloads.logs);
      logs.resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue =
        markers.logs;
      const metrics = structuredClone(metadataPayloads.metrics);
      metrics.resourceMetrics[0].scopeMetrics[0].metrics[0].name =
        markers.metrics;
      const traces = structuredClone(metadataPayloads.traces);
      traces.resourceSpans[0].scopeSpans[0].spans[0].name = markers.traces;
      await send(sourcePort, 'logs', logs);
      await send(sourcePort, 'metrics', metrics);
      await send(sourcePort, 'traces', traces);
      for (const [signal, name] of [
        ['logs', kafka.topic],
        ['metrics', kafka.metricTopic],
        ['traces', kafka.traceTopic],
      ] as const) {
        await waitFor(async () => (await kafka.offset(name)) === 1, 45_000);
        const consumed = await kafka.consume(name);
        const expectedMarker =
          signal === 'logs'
            ? markers.logs
            : signal === 'metrics'
              ? markers.metrics
              : markers.traces;
        expect(consumed.stdout).toContain(expectedMarker);
      }
    } catch (error) {
      throw new Error(`${String(error)}; Collector output=${diagnostics}`);
    } finally {
      if (child != null && child.exitCode == null && child.signalCode == null) {
        const stopped = new Promise<void>(done =>
          child!.once('close', () => done()),
        );
        child.kill('SIGTERM');
        await stopped;
      }
      await kafka.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});
