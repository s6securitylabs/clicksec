import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { z } from 'zod';

import {
  availablePort,
  sendOtlpLog,
  waitFor,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { createKafkaFixture } from '@/pipelines/__tests__/kafkaDestinationLiveFixture';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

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

live(
  'compiled Kafka TLS and SASL delivery on the source-bound Collector',
  () => {
    it.each([
      ['plain', 'PLAIN'],
      ['scram_sha_256', 'SCRAM-SHA-256'],
      ['scram_sha_512', 'SCRAM-SHA-512'],
    ] as const)(
      'refuses a wrong %s password, then drains its durable queue after hard restart',
      async (mechanism, expected) => {
        jest.useRealTimers();
        const directory = await mkdtemp(
          join(tmpdir(), 'clicksec-kafka-proof-'),
        );
        const sourcePort = await availablePort();
        const brokerPort = await availablePort();
        const kafka = await createKafkaFixture(directory, brokerPort);
        const configPath = join(directory, 'collector.json');
        const marker = `CLICKSEC-KAFKA-TLS-${expected}-RECOVERY`;
        let child: ReturnType<typeof spawn> | undefined;
        let diagnostics = '';
        try {
          const definition = parsePipelineDefinition({
            schemaVersion: 1,
            version: 1,
            name: 'Kafka TLS proof',
            enabled: true,
            target: { role: 'edge' },
            sources: [{ name: 'input', kind: 'otlp' }],
            processors: [{ preset: 'batch-memory' }],
            routes: [{ from: 'input', to: 'remote' }],
            destinations: [
              {
                destinationId: '60000000-0000-4000-8000-000000000005',
                name: 'remote',
                kind: 'kafka',
                brokers: [`tls://broker.example.test:${brokerPort}`],
                topics: {
                  logs: kafka.topic,
                  metrics: 'clicksec-metrics-proof',
                  traces: 'clicksec-traces-proof',
                },
                sasl: {
                  mechanism,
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
            pipelines: [{ id: 'kafka-proof', definition }],
          });
          const pipeline =
            compiled.config.service.pipelines['logs/pipe-kafka-proof'];
          if (pipeline == null || pipeline.exporters.length !== 1)
            throw new Error('Expected one compiled Kafka exporter');
          const exporterId = pipeline.exporters[0];
          const exporter = new Map(
            Object.entries(compiled.config.exporters ?? {}),
          ).get(exporterId);
          const kafkaExporter = z
            .object({
              brokers: z.array(z.string()),
              tls: z.object({ insecure: z.literal(false) }).passthrough(),
              auth: z.object({
                sasl: z.object({
                  mechanism: z.enum([
                    'PLAIN',
                    'SCRAM-SHA-256',
                    'SCRAM-SHA-512',
                  ]),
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
          expect(kafkaExporter.auth.sasl.mechanism).toBe(expected);
          const storageId = kafkaExporter.sending_queue.storage;
          const storage = new Map(
            Object.entries(compiled.config.extensions ?? {}),
          ).get(storageId);
          if (storage == null) throw new Error('Missing Kafka queue storage');
          // Product admission requires a public hostname. The fixture replaces
          // only that hostname and adds its local CA; TLS and SASL remain enabled.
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
                  ...kafkaExporter,
                  brokers: [`127.0.0.1:${brokerPort}`],
                  tls: { ...kafkaExporter.tls, ca_file: kafka.cert },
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
            const launched = spawn(
              resolve(binary!),
              [`--config=file:${configPath}`],
              {
                cwd: directory,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: envFor(password),
              },
            );
            for (const stream of [launched.stdout, launched.stderr])
              stream?.on('data', (chunk: Buffer) => {
                diagnostics = `${diagnostics}${chunk.toString()}`.slice(-8192);
              });
            return launched;
          };
          child = start('wrong-fixture-password');
          await waitForPort(sourcePort);
          await sendOtlpLog(sourcePort, marker);
          await waitFor(async () =>
            /SASL authentication failed|invalid credentials|Authentication failed/i.test(
              diagnostics,
            ),
          );
          expect(await kafka.offset()).toBe(0);
          const stopped = new Promise<void>(done =>
            child!.once('close', () => done()),
          );
          if (!child.kill('SIGKILL'))
            throw new Error('Collector hard stop failed');
          await stopped;
          expect(child.signalCode).toBe('SIGKILL');
          child = start(kafka.password);
          await waitForPort(sourcePort);
          await waitFor(async () => (await kafka.offset()) === 1, 45_000);
          const consumed = await kafka.consume();
          expect(consumed.stdout).toContain(marker);
        } catch (error) {
          throw new Error(`${String(error)}; Collector output=${diagnostics}`);
        } finally {
          if (
            child != null &&
            child.exitCode == null &&
            child.signalCode == null
          ) {
            const stopped = new Promise<void>(done =>
              child!.once('close', () => done()),
            );
            child.kill('SIGTERM');
            await stopped;
          }
          await kafka.close();
          await rm(directory, { recursive: true, force: true });
        }
      },
      180_000,
    );
  },
);
