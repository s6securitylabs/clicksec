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
import {
  access,
  bucket,
  createRustfsFixture,
  secret,
} from '@/pipelines/__tests__/s3DestinationLiveFixture';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_S3_COLLECTOR_BINARY;
const image = process.env.CLICKSEC_S3_RUSTFS_IMAGE;
const live = binary && image ? describe : describe.skip;
const run = promisify(execFile);
const marker = 'CLICKSEC-S3-QUEUE-RESTART-PROOF';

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
  'compiled S3 delivery on the source-bound Collector and local RustFS',
  () => {
    it('preserves an accepted log over a hard restart and uploads with signed TLS and AES256', async () => {
      jest.useRealTimers();
      const directory = await mkdtemp(join(tmpdir(), 'clicksec-s3-proof-'));
      const sourcePort = await availablePort();
      const storePort = await availablePort();
      const rustfs = await createRustfsFixture(directory, storePort, image!);
      const { cert, url } = rustfs;
      const sourceConfig = join(directory, 'source.json');
      const children: ReturnType<typeof spawn>[] = [];
      const diagnostics = new Map<ReturnType<typeof spawn>, string>();
      try {
        const definition = parsePipelineDefinition({
          schemaVersion: 1,
          version: 1,
          name: 'S3 proof',
          enabled: true,
          target: { role: 'edge' },
          sources: [{ name: 'input', kind: 'otlp' }],
          processors: [{ preset: 'batch-memory' }],
          routes: [{ from: 'input', to: 'remote' }],
          destinations: [
            {
              destinationId: '60000000-0000-4000-8000-000000000003',
              name: 'remote',
              kind: 's3',
              region: 'us-east-1',
              bucket,
              prefix: 'tenant/logs',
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
          pipelines: [{ id: 's3-proof', definition }],
        });
        const pipeline =
          compiled.config.service.pipelines['logs/pipe-s3-proof'];
        if (pipeline == null) throw new Error('Missing compiled log pipeline');
        const exporterId = pipeline.exporters[0];
        const exporter = new Map(
          Object.entries(compiled.config.exporters ?? {}),
        ).get(exporterId);
        if (exporter == null) throw new Error('Missing compiled S3 exporter');
        const uploader = z
          .object({
            s3uploader: z
              .object({
                endpoint: z.string(),
                s3_force_path_style: z.literal(true),
                disable_ssl: z.literal(false),
              })
              .passthrough(),
            sending_queue: z.object({ storage: z.string() }),
          })
          .parse(exporter);
        expect(uploader.s3uploader.endpoint).toBe(
          `https://s3.example.test:${storePort}`,
        );
        const storageId = uploader.sending_queue.storage;
        const storage = new Map(
          Object.entries(compiled.config.extensions ?? {}),
        ).get(storageId);
        if (storage == null) throw new Error('Missing compiled queue storage');
        await writeConfinedFile(
          directory,
          sourceConfig,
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
                ...exporter,
                s3uploader: { ...uploader.s3uploader, endpoint: url },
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
        const awsEnv = {
          PATH: process.env.PATH ?? '',
          AWS_ACCESS_KEY_ID: access,
          AWS_SECRET_ACCESS_KEY: secret,
          AWS_REGION: 'us-east-1',
          AWS_EC2_METADATA_DISABLED: 'true',
          AWS_CA_BUNDLE: cert,
        };
        await run(
          resolve(binary!),
          ['validate', `--config=file:${sourceConfig}`],
          {
            env: awsEnv,
            timeout: 10_000,
          },
        );
        const start = () => {
          const child = spawn(
            resolve(binary!),
            [`--config=file:${sourceConfig}`],
            { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'], env: awsEnv },
          );
          diagnostics.set(child, '');
          for (const stream of [child.stdout, child.stderr])
            stream?.on('data', (chunk: Buffer) => {
              diagnostics.set(
                child,
                `${diagnostics.get(child)}${chunk.toString()}`.slice(-4096),
              );
            });
          children.push(child);
          return child;
        };
        const sender = start();
        try {
          await waitForPort(sourcePort);
        } catch {
          throw new Error(
            `Collector startup failed: ${diagnostics.get(sender)}`,
          );
        }
        await sendOtlpLog(sourcePort, marker);
        const stopped = new Promise<void>(done =>
          sender.once('close', () => done()),
        );
        sender.kill('SIGKILL');
        await stopped;

        await rustfs.start();
        const restarted = start();
        try {
          await waitForPort(sourcePort);
        } catch {
          throw new Error(
            `Collector restart failed: ${diagnostics.get(restarted)}`,
          );
        }
        let keyName = '';
        try {
          await waitFor(async () => {
            const { stdout } = await rustfs.request(`${bucket}?list-type=2`);
            keyName = stdout.match(/<Key>([^<]+)<\/Key>/)?.[1] ?? '';
            return keyName.startsWith('tenant/logs/');
          });
        } catch {
          throw new Error(`S3 recovery failed: ${diagnostics.get(restarted)}`);
        }
        const objectUrl = `${url}/${bucket}/${keyName}`;
        const object = await rustfs.request(`${bucket}/${keyName}`);
        expect(object.stdout).toContain(marker);
        const head = await run('curl', [
          '--silent',
          '--show-error',
          '--max-time',
          '5',
          '--cacert',
          cert,
          '--aws-sigv4',
          'aws:amz:us-east-1:s3',
          '--user',
          `${access}:${secret}`,
          '-I',
          objectUrl,
        ]);
        expect(head.stdout).toMatch(/x-amz-server-side-encryption:\s*AES256/i);
        const anonymous = await run('curl', [
          '--silent',
          '--show-error',
          '--max-time',
          '5',
          '--cacert',
          cert,
          '-o',
          '/dev/null',
          '-w',
          '%{http_code}',
          objectUrl,
        ]);
        expect(anonymous.stdout).toBe('403');
      } finally {
        await Promise.all(
          children.map(
            child =>
              new Promise<void>(done => {
                if (child.exitCode != null || child.signalCode != null)
                  return done();
                child.once('close', () => done());
                child.kill('SIGTERM');
              }),
          ),
        );
        await rustfs.close();
        await rm(directory, { recursive: true, force: true });
      }
    }, 90_000);
  },
);
