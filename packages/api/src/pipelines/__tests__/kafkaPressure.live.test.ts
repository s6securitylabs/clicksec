import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { z } from 'zod';

import {
  availablePort,
  waitFor,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { createKafkaFixture } from '@/pipelines/__tests__/kafkaDestinationLiveFixture';
import {
  postLog,
  stopCollector,
  waitForPort,
} from '@/pipelines/__tests__/kafkaPressureLiveFixture';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_KAFKA_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const run = promisify(execFile);

live(
  'compiled Kafka exporter pressure on the source-bound Collector binary',
  () => {
    it('blocks under SASL failure and recovers acknowledged logs after hard restart', async () => {
      jest.useRealTimers();
      const directory = await mkdtemp(
        join(tmpdir(), 'clicksec-kafka-pressure-'),
      );
      try {
        const sourcePort = await availablePort();
        const brokerPort = await availablePort();
        const kafka = await createKafkaFixture(directory, brokerPort);
        const configPath = join(directory, 'collector.json');
        const children: ReturnType<typeof spawn>[] = [];
        let diagnostics = '';
        try {
          const definition = parsePipelineDefinition({
            schemaVersion: 1,
            version: 1,
            name: 'Kafka bounded pressure proof',
            enabled: true,
            target: { role: 'edge' },
            sources: [{ name: 'input', kind: 'otlp' }],
            processors: [],
            routes: [{ from: 'input', to: 'remote' }],
            destinations: [
              {
                destinationId: '60000000-0000-4000-8000-000000000014',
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
                signals: ['logs'],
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
            pipelines: [{ id: 'kafka-pressure', definition }],
          });
          const pipeline =
            compiled.config.service.pipelines['logs/pipe-kafka-pressure'];
          if (pipeline == null || pipeline.exporters.length !== 1)
            throw new Error('Missing compiled Kafka log exporter');
          const exporterId = pipeline.exporters[0];
          const exporter = new Map(
            Object.entries(compiled.config.exporters ?? {}),
          ).get(exporterId);
          const parsed = z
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
              sending_queue: z
                .object({
                  storage: z.string(),
                  block_on_overflow: z.literal(true),
                  queue_size: z.number(),
                  num_consumers: z.number(),
                })
                .passthrough(),
            })
            .passthrough()
            .parse(exporter);
          expect(parsed.brokers).toEqual([`broker.example.test:${brokerPort}`]);
          expect(parsed.sending_queue.queue_size).toBe(1000);
          expect(parsed.sending_queue.num_consumers).toBe(4);
          const storageId = parsed.sending_queue.storage;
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
                [storageId]: {
                  ...storage,
                  directory: join(directory, 'queue'),
                },
              },
              exporters: {
                [exporterId]: {
                  ...parsed,
                  brokers: [`127.0.0.1:${brokerPort}`],
                  tls: { ...parsed.tls, ca_file: kafka.cert },
                  sending_queue: { ...parsed.sending_queue, queue_size: 2 },
                },
              },
              service: {
                telemetry: { metrics: { level: 'none', readers: [] } },
                extensions: [storageId],
                pipelines: {
                  logs: { receivers: ['otlp'], exporters: [exporterId] },
                },
              },
            }),
          );
          await kafka.start();
          expect(await kafka.offset()).toBe(0);
          const envFor = (password: string) => ({
            PATH: process.env.PATH ?? '',
            CLICKSEC_KAFKA_PASSWORD: password,
          });
          await run(
            resolve(binary!),
            ['validate', `--config=file:${configPath}`],
            {
              env: envFor('wrong-fixture-password'),
              timeout: 10_000,
            },
          );
          const start = (password: string) => {
            const child = spawn(
              resolve(binary!),
              [`--config=file:${configPath}`],
              {
                cwd: directory,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: envFor(password),
              },
            );
            for (const stream of [child.stdout, child.stderr])
              stream?.on('data', (chunk: Buffer) => {
                diagnostics = `${diagnostics}${chunk.toString()}`.slice(-8192);
              });
            children.push(child);
            return child;
          };
          const sender = start('wrong-fixture-password');
          await waitForPort(sourcePort);
          const accepted: string[] = [];
          let pressureResult: number | 'timeout' = 0;
          for (let index = 0; index < 12; index += 1) {
            const marker = `CLICKSEC-KAFKA-PRESSURE-${String(index).padStart(2, '0')}`;
            const result = await postLog(sourcePort, marker);
            if (result === 200) {
              accepted.push(marker);
              continue;
            }
            pressureResult = result;
            break;
          }
          expect(accepted.length).toBeGreaterThan(0);
          expect(accepted.length).toBeLessThanOrEqual(
            2 + parsed.sending_queue.num_consumers,
          );
          expect(['timeout', 429, 503]).toContain(pressureResult);
          await waitFor(async () =>
            /SASL authentication failed|invalid credentials|Authentication failed/i.test(
              diagnostics,
            ),
          );
          expect(await kafka.offset()).toBe(0);
          console.log('Kafka pressure probe', {
            acknowledged: accepted.length,
            overflowRequest: pressureResult,
            preRestartOffset: 0,
          });
          const stopped = new Promise<void>(done =>
            sender.once('close', () => done()),
          );
          if (!sender.kill('SIGKILL'))
            throw new Error('Collector hard stop failed');
          await stopped;
          expect(sender.signalCode).toBe('SIGKILL');
          start(kafka.password);
          await waitForPort(sourcePort);
          let observedOffset = 0;
          await waitFor(async () => {
            const offset = await kafka.offset();
            if (offset < accepted.length) return false;
            const consumed = await kafka.consume(kafka.topic, offset);
            observedOffset = offset;
            return accepted.every(marker => consumed.stdout.includes(marker));
          }, 60_000);
          console.log('Kafka pressure recovery', {
            acknowledged: accepted.length,
            recoveredOffset: observedOffset,
          });
        } catch (error) {
          throw new Error(`${String(error)}; Collector output=${diagnostics}`, {
            cause: error,
          });
        } finally {
          const stopped = await Promise.allSettled(children.map(stopCollector));
          await kafka.close();
          expect(stopped.every(result => result.status === 'fulfilled')).toBe(
            true,
          );
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }, 180_000);
  },
);
