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
import { compileCollectorConfig } from '@/pipelines/compiler';
import { parsePipelineDefinition } from '@/pipelines/schema';
import {
  readConfinedFile,
  writeConfinedFile,
} from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_GRPC_COLLECTOR_BINARY;
const live = binary ? describe : describe.skip;
const run = promisify(execFile);
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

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

live('compiled OTLP gRPC delivery on the source-bound Collector', () => {
  it('drains its durable queue over TLS after an outage and hard restart', async () => {
    jest.useRealTimers();
    const directory = await mkdtemp(join(tmpdir(), 'clicksec-grpc-proof-'));
    const sourcePort = await availablePort();
    const sinkPort = await availablePort();
    const cert = join(directory, 'sink.crt');
    const key = join(directory, 'sink.key');
    const output = join(directory, 'delivered.json');
    const children: ReturnType<typeof spawn>[] = [];
    const diagnostics = new Map<ReturnType<typeof spawn>, string>();
    try {
      await run('openssl', [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
      ]);
      const definition = parsePipelineDefinition({
        schemaVersion: 1,
        version: 1,
        name: 'gRPC proof',
        enabled: true,
        target: { role: 'edge' },
        sources: [{ name: 'input', kind: 'otlp' }],
        processors: [{ preset: 'batch-memory' }],
        routes: [{ from: 'input', to: 'remote' }],
        destinations: [
          {
            destinationId: '60000000-0000-4000-8000-000000000002',
            name: 'remote',
            kind: 'otlp-grpc',
            endpoint: `https://grpc.example.test:${sinkPort}`,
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
        pipelines: [{ id: 'grpc-proof', definition }],
      });
      const pipeline =
        compiled.config.service.pipelines['logs/pipe-grpc-proof'];
      if (pipeline == null) throw new Error('Missing compiled log pipeline');
      const exporterId = pipeline.exporters[0];
      const exporter = new Map(
        Object.entries(compiled.config.exporters ?? {}),
      ).get(exporterId);
      if (exporter == null) throw new Error('Missing compiled gRPC exporter');
      expect(exporter).toMatchObject({
        endpoint: `grpc.example.test:${sinkPort}`,
        tls: { insecure: false },
      });
      // Product admission forbids private destinations. Only the hostname is
      // replaced for the isolated transport fixture; TLS remains enabled.
      const loopbackExporter = {
        ...exporter,
        endpoint: `localhost:${sinkPort}`,
      };
      const storageId = z
        .object({
          sending_queue: z.object({ storage: z.string() }),
        })
        .parse(exporter).sending_queue.storage;
      const storage = new Map(
        Object.entries(compiled.config.extensions ?? {}),
      ).get(storageId);
      if (storage == null) throw new Error('Missing compiled queue storage');
      const sourceConfig = join(directory, 'source.json');
      const sinkConfig = join(directory, 'sink.json');
      await writeConfinedFile(
        directory,
        sourceConfig,
        JSON.stringify({
          receivers: {
            otlp: {
              protocols: {
                http: {
                  endpoint: `127.0.0.1:${sourcePort}`,
                },
              },
            },
          },
          extensions: {
            [storageId]: {
              ...storage,
              directory: join(directory, 'queue'),
            },
          },
          exporters: { [exporterId]: loopbackExporter },
          service: {
            telemetry: { metrics: { level: 'none', readers: [] } },
            extensions: [storageId],
            pipelines: {
              logs: {
                receivers: ['otlp'],
                exporters: [exporterId],
              },
            },
          },
        }),
      );
      await writeConfinedFile(
        directory,
        sinkConfig,
        JSON.stringify({
          receivers: {
            otlp: {
              protocols: {
                grpc: {
                  endpoint: `127.0.0.1:${sinkPort}`,
                  tls: { cert_file: cert, key_file: key },
                },
              },
            },
          },
          exporters: {
            file: {
              path: output,
              format: 'json',
              flush_interval: '100ms',
            },
          },
          service: {
            telemetry: { metrics: { level: 'none', readers: [] } },
            pipelines: { logs: { receivers: ['otlp'], exporters: ['file'] } },
          },
        }),
      );
      await run(resolve(binary!), ['validate', `--config=file:${sinkConfig}`], {
        env: { PATH: process.env.PATH ?? '' },
        timeout: 10_000,
      });
      await run(
        resolve(binary!),
        ['validate', `--config=file:${sourceConfig}`],
        {
          env: { PATH: process.env.PATH ?? '', SSL_CERT_FILE: cert },
          timeout: 10_000,
        },
      );
      const start = (config: string, env: NodeJS.ProcessEnv = {}) => {
        const child = spawn(resolve(binary!), [`--config=file:${config}`], {
          cwd: directory,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { PATH: process.env.PATH ?? '', ...env },
        });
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
      const source = start(sourceConfig, { SSL_CERT_FILE: cert });
      try {
        await waitForPort(sourcePort);
      } catch {
        throw new Error(`Source startup failed: ${diagnostics.get(source)}`);
      }
      const marker = 'CLICKSEC-GRPC-PHYSICAL-DELIVERY';
      await sendOtlpLog(sourcePort, marker);
      await pause(500);
      const stopped = new Promise<void>(done =>
        source.once('close', () => done()),
      );
      source.kill('SIGKILL');
      await stopped;
      const sink = start(sinkConfig);
      try {
        await waitForPort(sinkPort);
      } catch {
        throw new Error(`Sink startup failed: ${diagnostics.get(sink)}`);
      }
      const restarted = start(sourceConfig, { SSL_CERT_FILE: cert });
      try {
        await waitForPort(sourcePort);
      } catch {
        throw new Error(`Restart failed: ${diagnostics.get(restarted)}`);
      }
      const deadline = Date.now() + 10_000;
      let delivered = '';
      while (Date.now() < deadline) {
        try {
          delivered = await readConfinedFile(directory, output);
        } catch (error) {
          if (
            error == null ||
            typeof error !== 'object' ||
            !('code' in error) ||
            error.code !== 'ENOENT'
          )
            throw error;
        }
        if (delivered.includes(marker)) break;
        await pause(50);
      }
      expect(delivered).toContain(marker);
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
      await rm(directory, { recursive: true, force: true });
    }
  }, 40_000);
});
