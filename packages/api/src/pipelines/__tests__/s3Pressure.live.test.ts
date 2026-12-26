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
import {
  bucket,
  createRustfsFixture,
} from '@/pipelines/__tests__/s3DestinationLiveFixture';
import {
  portOpen,
  postLog,
  stopCollector,
  waitForPort,
} from '@/pipelines/__tests__/s3PressureLiveFixture';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_S3_COLLECTOR_BINARY;
const image = process.env.CLICKSEC_S3_RUSTFS_IMAGE;
const live = binary && image ? describe : describe.skip;
const run = promisify(execFile);
live(
  'compiled S3 exporter pressure on the source-bound Collector binary',
  () => {
    it.each([
      // Exact admissions are a regression for the pinned S28 binary. Other
      // Collector versions may account for in-flight queue items differently.
      { queueSize: 2, maxAttempts: 12 },
      { queueSize: 1000, maxAttempts: 1012 },
    ])(
      'blocks at queue size $queueSize and drains after hard restart',
      async ({ queueSize, maxAttempts }) => {
        jest.useRealTimers();
        const directory = await mkdtemp(
          join(tmpdir(), 'clicksec-s3-pressure-'),
        );
        const sourcePort = await availablePort();
        const storePort = await availablePort();
        const rustfs = await createRustfsFixture(directory, storePort, image!);
        const configPath = join(directory, 'collector.json');
        const children: ReturnType<typeof spawn>[] = [];
        let diagnostics = '';
        try {
          const definition = parsePipelineDefinition({
            schemaVersion: 1,
            version: 1,
            name: 'S3 bounded pressure proof',
            enabled: true,
            target: { role: 'edge' },
            sources: [{ name: 'input', kind: 'otlp' }],
            processors: [],
            routes: [{ from: 'input', to: 'remote' }],
            destinations: [
              {
                destinationId: '60000000-0000-4000-8000-000000000013',
                name: 'remote',
                kind: 's3',
                region: 'us-east-1',
                bucket,
                prefix: 'tenant/pressure',
                endpoint: `https://s3.example.test:${storePort}`,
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
            pipelines: [{ id: 's3-pressure', definition }],
          });
          const pipeline =
            compiled.config.service.pipelines['logs/pipe-s3-pressure'];
          if (pipeline == null || pipeline.exporters.length !== 1)
            throw new Error('Missing compiled S3 log exporter');
          const exporterId = pipeline.exporters[0];
          const exporter = new Map(
            Object.entries(compiled.config.exporters ?? {}),
          ).get(exporterId);
          const parsed = z
            .object({
              s3uploader: z.object({ endpoint: z.string() }).passthrough(),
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
          expect(parsed.sending_queue.queue_size).toBe(1000);
          expect(parsed.sending_queue.num_consumers).toBe(4);
          const storageId = parsed.sending_queue.storage;
          const storage = new Map(
            Object.entries(compiled.config.extensions ?? {}),
          ).get(storageId);
          if (storage == null) throw new Error('Missing S3 queue storage');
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
                  s3uploader: { ...parsed.s3uploader, endpoint: rustfs.url },
                  sending_queue: {
                    ...parsed.sending_queue,
                    queue_size: queueSize,
                  },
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
          const env = {
            PATH: process.env.PATH ?? '',
            AWS_ACCESS_KEY_ID: 'clicksec-s3-proof-access',
            AWS_SECRET_ACCESS_KEY: 'clicksec-s3-proof-secret-placeholder',
            AWS_REGION: 'us-east-1',
            AWS_EC2_METADATA_DISABLED: 'true',
            AWS_CA_BUNDLE: rustfs.cert,
          };
          await run(
            resolve(binary!),
            ['validate', `--config=file:${configPath}`],
            {
              env,
              timeout: 10_000,
            },
          );
          const start = () => {
            const child = spawn(
              resolve(binary!),
              [`--config=file:${configPath}`],
              {
                cwd: directory,
                stdio: ['ignore', 'pipe', 'pipe'],
                env,
              },
            );
            for (const stream of [child.stdout, child.stderr])
              stream?.on('data', (chunk: Buffer) => {
                diagnostics = `${diagnostics}${chunk.toString()}`.slice(-8192);
              });
            children.push(child);
            return child;
          };
          const sender = start();
          await waitForPort(sourcePort);
          // The fresh fixture has not started RustFS or created its bucket yet.
          expect(await portOpen(storePort)).toBe(false);
          const accepted: string[] = [];
          let pressureResult: number | 'timeout' = 0;
          for (let index = 0; index < maxAttempts; index += 1) {
            const marker = `CLICKSEC-S3-PRESSURE-${queueSize}-${String(index).padStart(4, '0')}`;
            const result = await postLog(sourcePort, marker);
            if (result === 200) {
              accepted.push(marker);
              continue;
            }
            pressureResult = result;
            break;
          }
          expect(accepted).toHaveLength(queueSize);
          expect(pressureResult).toBe('timeout');
          expect(await portOpen(storePort)).toBe(false);
          console.log('S3 pressure probe', {
            queueSize,
            acknowledged: accepted.length,
            overflowRequest: pressureResult,
          });
          const stopped = new Promise<void>(done =>
            sender.once('close', () => done()),
          );
          if (!sender.kill('SIGKILL'))
            throw new Error('Collector hard stop failed');
          await stopped;
          expect(sender.signalCode).toBe('SIGKILL');
          await rustfs.start();
          start();
          await waitForPort(sourcePort);
          let recoveredObjects = 0;
          let keys: string[] = [];
          const listKeys = async () => {
            const listed: string[] = [];
            let token: string | undefined;
            while (true) {
              const suffix =
                token == null
                  ? ''
                  : `&continuation-token=${encodeURIComponent(token)}`;
              const { stdout } = await rustfs.request(
                `${bucket}?list-type=2${suffix}`,
              );
              listed.push(
                ...[...stdout.matchAll(/<Key>([^<]+)<\/Key>/g)].map(
                  match => match[1],
                ),
              );
              if (stdout.includes('<IsTruncated>false</IsTruncated>'))
                return listed;
              token = stdout.match(
                /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/,
              )?.[1];
              if (
                !stdout.includes('<IsTruncated>true</IsTruncated>') ||
                token == null
              )
                throw new Error('Invalid paginated S3 listing');
            }
          };
          await waitFor(
            async () => {
              keys = await listKeys();
              recoveredObjects = keys.length;
              return recoveredObjects >= accepted.length;
            },
            queueSize === 1000 ? 240_000 : 60_000,
          );
          // A timed-out client has no terminal server receipt. Its request
          // may still be queued, so only assert recovery of acknowledged logs.
          expect(recoveredObjects).toBeGreaterThanOrEqual(accepted.length);
          const bodies: string[] = [];
          for (let offset = 0; offset < keys.length; offset += 25) {
            const objects = await Promise.all(
              keys
                .slice(offset, offset + 25)
                .map(key => rustfs.request(`${bucket}/${key}`)),
            );
            bodies.push(...objects.map(object => object.stdout));
          }
          expect(
            accepted.every(marker =>
              bodies.some(body => body.includes(marker)),
            ),
          ).toBe(true);
          console.log('S3 pressure recovery', {
            queueSize,
            acknowledged: accepted.length,
            recoveredObjects,
          });
        } catch (error) {
          throw new Error(`${String(error)}; Collector output=${diagnostics}`);
        } finally {
          const stopped = await Promise.allSettled(children.map(stopCollector));
          await rustfs
            .close()
            .finally(() => rm(directory, { recursive: true, force: true }));
          expect(stopped.every(result => result.status === 'fulfilled')).toBe(
            true,
          );
        }
      },
      360_000,
    );
  },
);
