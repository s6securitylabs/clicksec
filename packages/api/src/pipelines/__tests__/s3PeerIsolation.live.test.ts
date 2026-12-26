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
import {
  readConfinedFile,
  writeConfinedFile,
} from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_S3_COLLECTOR_BINARY;
const image = process.env.CLICKSEC_S3_RUSTFS_IMAGE;
const live = binary && image ? describe : describe.skip;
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

live('compiled S3 and file peer delivery', () => {
  it('keeps the file peer healthy during S3 outage and drains S3 after hard restart', async () => {
    jest.useRealTimers();
    const directory = await mkdtemp(join(tmpdir(), 'clicksec-s3-peer-'));
    const sourcePort = await availablePort();
    const storePort = await availablePort();
    const rustfs = await createRustfsFixture(directory, storePort, image!);
    const filePath = join(directory, 'peer', 'telemetry.json');
    const configPath = join(directory, 'collector.json');
    const marker = 'CLICKSEC-S3-PEER-ISOLATION';
    let child: ReturnType<typeof spawn> | undefined;
    let diagnostics = '';
    try {
      const definition = parsePipelineDefinition({
        schemaVersion: 1,
        version: 1,
        name: 'S3 peer proof',
        enabled: true,
        target: { role: 'edge' },
        sources: [{ name: 'input', kind: 'otlp' }],
        processors: [{ preset: 'batch-memory' }],
        routes: [
          { from: 'input', to: 'remote' },
          { from: 'input', to: 'local' },
        ],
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
          {
            destinationId: '60000000-0000-4000-8000-000000000004',
            name: 'local',
            kind: 'file',
            format: 'json',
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
        pipelines: [{ id: 's3-peer', definition }],
      });
      const pipeline = compiled.config.service.pipelines['logs/pipe-s3-peer'];
      if (pipeline == null || pipeline.exporters.length !== 2)
        throw new Error('Expected compiled S3 and file exporters');
      const exporters = new Map(
        Object.entries(compiled.config.exporters ?? {}),
      );
      const s3Id = pipeline.exporters.find(
        id =>
          z.object({ s3uploader: z.unknown() }).safeParse(exporters.get(id))
            .success,
      );
      if (s3Id == null) throw new Error('Missing S3 exporter');
      const fileId = pipeline.exporters.find(id => id !== s3Id);
      if (fileId == null) throw new Error('Missing file exporter');
      const s3 = z
        .object({
          s3uploader: z
            .object({
              endpoint: z.string(),
              s3_force_path_style: z.literal(true),
            })
            .passthrough(),
          sending_queue: z.object({ storage: z.string() }),
        })
        .parse(exporters.get(s3Id));
      const file = z
        .object({ path: z.string() })
        .passthrough()
        .parse(exporters.get(fileId));
      expect(s3.s3uploader.endpoint).toBe(
        `https://s3.example.test:${storePort}`,
      );
      const storageId = s3.sending_queue.storage;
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
            [storageId]: { ...storage, directory: join(directory, 'queue') },
          },
          exporters: {
            [s3Id]: {
              ...exporters.get(s3Id),
              s3uploader: { ...s3.s3uploader, endpoint: rustfs.url },
            },
            [fileId]: { ...file, path: filePath },
          },
          service: {
            telemetry: { metrics: { level: 'none', readers: [] } },
            extensions: [storageId],
            pipelines: {
              logs: { receivers: ['otlp'], exporters: pipeline.exporters },
            },
          },
        }),
      );
      const env = {
        PATH: process.env.PATH ?? '',
        AWS_ACCESS_KEY_ID: access,
        AWS_SECRET_ACCESS_KEY: secret,
        AWS_REGION: 'us-east-1',
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_CA_BUNDLE: rustfs.cert,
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
      await sendOtlpLog(sourcePort, marker);
      await waitFor(async () =>
        (await readConfinedFile(directory, filePath)).includes(marker),
      );
      // The store has not been started, so a delivered file peer cannot be
      // explained by synchronous success at S3.
      const stopped = new Promise<void>(done =>
        child!.once('close', () => done()),
      );
      if (!child.kill('SIGKILL')) throw new Error('Collector hard stop failed');
      await stopped;
      expect(child.signalCode).toBe('SIGKILL');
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
      await rustfs.start();
      let keyName = '';
      await waitFor(async () => {
        const { stdout } = await rustfs.request(`${bucket}?list-type=2`);
        keyName = stdout.match(/<Key>([^<]+)<\/Key>/)?.[1] ?? '';
        return keyName.startsWith('tenant/logs/');
      });
      const { stdout } = await rustfs.request(`${bucket}/${keyName}`);
      expect(stdout).toContain(marker);
      expect(
        (await readConfinedFile(directory, filePath)).split(marker),
      ).toHaveLength(2);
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
      await rustfs.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);
});
