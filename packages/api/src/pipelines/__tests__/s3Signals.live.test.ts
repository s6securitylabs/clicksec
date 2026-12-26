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
import {
  access,
  bucket,
  createRustfsFixture,
  secret,
} from '@/pipelines/__tests__/s3DestinationLiveFixture';
import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';
import { metadataPayloads } from '@/pipelines/testSupport/managedReplayMetadataPayloads';

const binary = process.env.CLICKSEC_S3_COLLECTOR_BINARY;
const image = process.env.CLICKSEC_S3_RUSTFS_IMAGE;
const live = binary && image ? describe : describe.skip;
const run = promisify(execFile);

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

live('compiled S3 per-signal delivery on the source-bound Collector', () => {
  it('writes signed, AES256 objects containing exact log, metric and trace markers', async () => {
    jest.useRealTimers();
    const directory = await mkdtemp(join(tmpdir(), 'clicksec-s3-signals-'));
    const sourcePort = await availablePort();
    const storePort = await availablePort();
    const rustfs = await createRustfsFixture(directory, storePort, image!);
    const configPath = join(directory, 'collector.json');
    const markers = {
      logs: 'CLICKSEC-S3-SIGNAL-LOG',
      metrics: 'clicksec.s3.signal.metric',
      traces: 'CLICKSEC-S3-SIGNAL-TRACE',
    };
    let child: ReturnType<typeof spawn> | undefined;
    let diagnostics = '';
    try {
      const definition = parsePipelineDefinition({
        schemaVersion: 1,
        version: 1,
        name: 'S3 signal proof',
        enabled: true,
        target: { role: 'edge' },
        sources: [{ name: 'input', kind: 'otlp' }],
        processors: [{ preset: 'batch-memory' }],
        routes: [{ from: 'input', to: 'remote' }],
        destinations: [
          {
            destinationId: '60000000-0000-4000-8000-000000000007',
            name: 'remote',
            kind: 's3',
            region: 'us-east-1',
            bucket,
            prefix: 'tenant/signals',
            endpoint: `https://s3.example.test:${storePort}`,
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
        pipelines: [{ id: 's3-signals', definition }],
      });
      const signals = ['logs', 'metrics', 'traces'] as const;
      const exporterIds = signals.map(signal => {
        const pipeline =
          compiled.config.service.pipelines[`${signal}/pipe-s3-signals`];
        if (pipeline == null || pipeline.exporters.length !== 1)
          throw new Error(`Missing compiled ${signal} pipeline`);
        return pipeline.exporters[0];
      });
      expect(new Set(exporterIds).size).toBe(1);
      const exporterId = exporterIds[0];
      const exporter = new Map(
        Object.entries(compiled.config.exporters ?? {}),
      ).get(exporterId);
      const s3 = z
        .object({
          marshaler: z.literal('otlp_json'),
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
            [exporterId]: {
              ...exporter,
              s3uploader: { ...s3.s3uploader, endpoint: rustfs.url },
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
      await rustfs.start();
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

      const markerToKey = new Map<string, string>();
      await waitFor(async () => {
        const { stdout } = await rustfs.request(`${bucket}?list-type=2`);
        const keys = [...stdout.matchAll(/<Key>([^<]+)<\/Key>/gu)].map(
          match => match[1],
        );
        for (const key of keys) {
          if (!key.startsWith('tenant/signals/')) continue;
          const object = await rustfs.request(`${bucket}/${key}`);
          for (const marker of Object.values(markers))
            if (object.stdout.includes(marker)) markerToKey.set(marker, key);
        }
        return markerToKey.size === 3;
      }, 45_000);
      expect(new Set(markerToKey.values()).size).toBe(3);
      for (const key of markerToKey.values()) {
        const { stdout } = await run('curl', [
          '--silent',
          '--show-error',
          '--max-time',
          '5',
          '--cacert',
          rustfs.cert,
          '--aws-sigv4',
          'aws:amz:us-east-1:s3',
          '--user',
          `${access}:${secret}`,
          '-I',
          `${rustfs.url}/${bucket}/${key}`,
        ]);
        expect(stdout).toMatch(/HTTP\/(?:1\.1|2) 200/u);
        expect(stdout).toMatch(/x-amz-server-side-encryption:\s*AES256/iu);
        const anonymous = await run('curl', [
          '--silent',
          '--show-error',
          '--max-time',
          '5',
          '--cacert',
          rustfs.cert,
          '-o',
          '/dev/null',
          '-w',
          '%{http_code}',
          `${rustfs.url}/${bucket}/${key}`,
        ]);
        expect(anonymous.stdout).toBe('403');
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
      await rustfs.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);
});
