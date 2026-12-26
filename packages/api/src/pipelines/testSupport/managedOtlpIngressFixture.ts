import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import * as protobuf from 'protobufjs';

import {
  attachManagedConfigContract,
  MANAGED_CONFIG_GUARD,
  type ManagedConfigContract,
} from '@/pipelines/managedConfigContract';

const opampProto = protobuf.loadSync(
  resolve(__dirname, '../../opamp/proto/opamp.proto'),
);
const agentToServer = opampProto.lookupType('opamp.AgentToServer');
const serverToAgent = opampProto.lookupType('opamp.ServerToAgent');
import type { CollectorConfig } from '@/pipelines/baseline';

type LogRecord = {
  body?: { stringValue?: string };
  attributes?: Array<{ key: string; value: { stringValue?: string } }>;
};
type Attributes = LogRecord['attributes'];
export type Capture = {
  path: string;
  payload: {
    resourceLogs?: Array<{
      resource?: { attributes?: Attributes };
      scopeLogs?: Array<{
        scope?: { attributes?: Attributes };
        logRecords?: LogRecord[];
      }>;
    }>;
  };
};
type Fixture = {
  captures: Capture[];
  send: (marker: string, attributes?: Record<string, string>) => Promise<void>;
  sendSignal: (
    signal: 'logs' | 'metrics' | 'traces',
    payload: unknown,
    credential?: string,
  ) => Promise<void>;
  waitFor: (
    predicate: () => boolean | Promise<boolean>,
    label: string,
  ) => Promise<void>;
  drain: () => Promise<void>;
};
const BOOTSTRAP = resolve(
  __dirname,
  '../../../../../docker/otel-collector/config.yaml',
);
const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const hasErrorCode = (error: unknown, code: string) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === code;

const resolveConfinedPath = (root: string, path: string) => {
  const rootPath = resolve(root);
  const candidate = resolve(path);
  const relativePath = relative(rootPath, candidate);
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error(`Test path escapes its temporary root: ${path}`);
  }
  return candidate;
};

export const writeConfinedFile = (
  root: string,
  path: string,
  contents: string | Uint8Array,
) =>
  writeFile(resolveConfinedPath(root, path), contents, {
    flag:
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_NOFOLLOW,
    mode: 0o600,
  });

export const readConfinedBytes = (root: string, path: string) =>
  readFile(resolveConfinedPath(root, path), {
    flag: constants.O_RDONLY | constants.O_NOFOLLOW,
  });

export const readConfinedFile = async (root: string, path: string) =>
  (await readConfinedBytes(root, path)).toString('utf8');

const createConfinedDirectory = (root: string, path: string) =>
  mkdir(resolveConfinedPath(root, path), { recursive: true, mode: 0o700 });

async function within<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>(done => {
        timer = setTimeout(() => done(undefined), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const listen = (server: Server): Promise<number> =>
  new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string')
        reject(new Error('Missing TCP address'));
      else done(address.port);
    });
  });
const close = (server: Server): Promise<void> =>
  new Promise((done, reject) => {
    if (!server.listening) return done();
    server.close(error => (error ? reject(error) : done()));
  });

const post = (
  port: number,
  key: string,
  payload: unknown,
  signal: 'logs' | 'metrics' | 'traces' = 'logs',
): Promise<void> =>
  new Promise((done, reject) => {
    const body = JSON.stringify(payload);
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: `/v1/${signal}`,
        method: 'POST',
        agent: false,
        headers: {
          authorization: key,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      res => {
        let response = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          response += chunk;
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            if (res.statusCode !== 200)
              throw new Error(`OTLP ${res.statusCode}: ${response}`);
            const result = JSON.parse(response);
            const rejected =
              signal === 'logs'
                ? result.partialSuccess?.rejectedLogRecords
                : signal === 'metrics'
                  ? result.partialSuccess?.rejectedDataPoints
                  : result.partialSuccess?.rejectedSpans;
            if (Number(rejected ?? 0) !== 0) {
              throw new Error(`OTLP rejected records: ${response}`);
            }
            done();
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    const timer = setTimeout(
      () => req.destroy(new Error('OTLP request exceeded 1s')),
      1_000,
    );
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(body);
  });

/** One child at a time; all active listeners and storage belong to this fixture. */
export async function runCollector(
  binary: string,
  original: CollectorConfig,
  ingestionKey: string,
  managedExporter: string | readonly string[] | undefined,
  exercise: (fixture: Fixture) => Promise<void>,
  customConfig?: Record<string, unknown>,
  expectGuardRefusal = false,
): Promise<Capture[]> {
  const executable = resolve(binary);
  const directory = await mkdtemp(
    join(process.env.TMPDIR || tmpdir(), 'managed-otlp-live-'),
  );
  const captures: Capture[] = [];
  const reservations: Server[] = [];
  const sockets = new Set<Socket>();
  let asynchronousError: unknown;
  let stopping = false;
  const sink = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    let length = 0;
    req.on('error', error => {
      if (
        !(
          stopping &&
          req.url === '/v1/opamp' &&
          (error as NodeJS.ErrnoException).code === 'ECONNRESET'
        )
      )
        asynchronousError = error;
    });
    res.on('error', error => {
      asynchronousError = error;
    });
    req.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > 4 * 1024 * 1024) {
        asynchronousError = new Error('Capture request exceeded 4 MiB');
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        if (req.method === 'POST' && req.url === '/v1/opamp') {
          const message = agentToServer.decode(Buffer.concat(chunks));
          if (
            !('instanceUid' in message) ||
            !Buffer.isBuffer(message.instanceUid)
          ) {
            throw new Error('Fixture OpAMP message missing instance UID');
          }
          res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end(
            Buffer.from(
              serverToAgent
                .encode({
                  instanceUid: message.instanceUid,
                  customCapabilities: {
                    capabilities: ['io.clicksec.lifecycle.v1'],
                  },
                })
                .finish(),
            ),
          );
          return;
        }
        if (
          req.method !== 'POST' ||
          !/^\/(baseline|managed)\/v1\/(logs|metrics|traces)$/.test(
            req.url ?? '',
          )
        ) {
          throw new Error(
            `Unexpected capture request: ${req.method} ${req.url}`,
          );
        }
        if (
          req.headers['content-encoding'] &&
          req.headers['content-encoding'] !== 'identity'
        ) {
          throw new Error('Capture requires uncompressed OTLP JSON');
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new Error('Invalid OTLP JSON envelope');
        }
        captures.push({ path: req.url!, payload });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      } catch (error) {
        asynchronousError = error;
        res.writeHead(400).end();
      }
    });
  });
  sink.on('error', error => {
    asynchronousError = error;
  });
  sink.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  try {
    const sinkPort = await listen(sink);
    // Hold all reservations simultaneously so the three allocated ports differ.
    const ports: number[] = [];
    for (let index = 0; index < 3; index++) {
      const reservation = createServer(socket => socket.destroy());
      reservations.push(reservation);
      ports.push(await listen(reservation));
    }
    const [grpcPort, httpPort, fluentPort] = ports;
    const config = structuredClone(original);
    const otlp = config.receivers['otlp/hyperdx'];
    if (!otlp) throw new Error('Compiled OTLP receiver is missing');
    otlp.protocols.grpc.endpoint = `127.0.0.1:${grpcPort}`;
    otlp.protocols.http.endpoint = `127.0.0.1:${httpPort}`;
    config.receivers.fluentforward.endpoint = `127.0.0.1:${fluentPort}`;
    config.receivers.prometheus.config.scrape_configs = [
      { job_name: 'fixture-no-targets', static_configs: [] },
    ];
    Object.assign(config.service, {
      telemetry: { metrics: { level: 'none', readers: [] } },
    });
    const batch = config.processors?.batch;
    if (batch != null && (typeof batch !== 'object' || Array.isArray(batch))) {
      throw new Error('Compiled batch processor is invalid');
    }
    config.processors = {
      ...config.processors,
      batch: {
        ...batch,
        timeout: '100ms',
      },
    };
    for (const [id, extension] of Object.entries(config.extensions)) {
      if (id.split('/')[0] !== 'file_storage') continue;
      extension.directory = join(
        directory,
        `storage-${id.replace(/[^a-zA-Z0-9-]/g, '_')}`,
      );
      await createConfinedDirectory(directory, extension.directory);
    }
    if (!config.exporters) throw new Error('Compiled exporters are missing');
    const exporters = new Map(Object.entries(config.exporters));
    const replacements = new Map<string, string>();
    for (const id of exporters.keys()) {
      if (id.split('/')[0] !== 'clickhouse') continue;
      const captureId = `otlp_http/baseline-capture-${replacements.size}`;
      replacements.set(id, captureId);
      exporters.delete(id);
      exporters.set(captureId, {
        endpoint: `http://127.0.0.1:${sinkPort}/baseline`,
        encoding: 'json',
        compression: 'none',
      });
    }
    if (replacements.size !== 2)
      throw new Error('Expected both physical baseline ClickHouse exporters');
    // Change exporter references only. In particular, never remove OTLP from
    // logs/in here: doing so would hide the compiler ownership regression.
    for (const pipeline of Object.values(config.service.pipelines)) {
      pipeline.exporters = pipeline.exporters.map(
        id => replacements.get(id) ?? id,
      );
    }
    if (managedExporter) {
      config.extensions['opamp/fixture'] = {
        server: {
          http: {
            endpoint: `http://127.0.0.1:${sinkPort}/v1/opamp`,
            polling_interval: '1s',
          },
        },
      };
      config.service.extensions.push('opamp/fixture');
      for (const id of [managedExporter].flat()) {
        const managedExporterConfig = exporters.get(id);
        if (!managedExporterConfig)
          throw new Error('Managed exporter is missing');
        Object.assign(managedExporterConfig, {
          endpoint: `http://127.0.0.1:${sinkPort}/managed`,
          encoding: 'json',
          compression: 'none',
        });
      }
    }
    config.exporters = Object.fromEntries(exporters);
    // Physical sink substitution changes exporter IDs. Capture the trusted
    // fixture contract after substitution, before the untrusted custom layer.
    const originalContract: ManagedConfigContract | undefined = new Map(
      Object.entries(original.extensions),
    ).get(MANAGED_CONFIG_GUARD)?.contracts[0];
    attachManagedConfigContract(
      config,
      originalContract
        ? {
            pipelineIds: Object.keys(originalContract.pipelines),
            exporterIds: Object.keys(originalContract.exporters).map(
              id => replacements.get(id) ?? id,
            ),
            reservedExporterTypes: originalContract.reservedExporterTypes,
            forbiddenPipelineIds: originalContract.forbiddenPipelineIds,
            forbiddenExporterTypes: originalContract.forbiddenExporterTypes,
          }
        : undefined,
    );
    await Promise.all(reservations.map(close));
    const child = spawn(
      executable,
      [
        `--config=file:${BOOTSTRAP}`,
        ...(customConfig == null
          ? []
          : [`--config=yaml:${JSON.stringify(customConfig)}`]),
        `--config=yaml:${JSON.stringify(config)}`,
      ],
      {
        cwd: directory,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Deliberately do not inherit credentials, proxies or OTEL environment.
        env: {
          PATH: process.env.PATH ?? '',
          TMPDIR: directory,
          HYPERDX_LOG_LEVEL: 'info',
          CLICKSEC_GATEWAY_ID: '60000000-0000-4000-8000-000000000002',
          CLICKSEC_GATEWAY_INCARNATION: '60000000-0000-4000-8000-000000000003',
          CLICKHOUSE_ENDPOINT: `tcp://127.0.0.1:${sinkPort}?dial_timeout=1s`,
          CLICKHOUSE_USER: 'default',
          CLICKHOUSE_PASSWORD: '',
          HYPERDX_OTEL_EXPORTER_CLICKHOUSE_DATABASE: 'default',
          CLICKHOUSE_PROMETHEUS_METRICS_ENDPOINT: `127.0.0.1:${sinkPort}`,
        },
      },
    );
    let output = '';
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-32_768);
    };
    child.stdout!.on('data', append);
    child.stderr!.on('data', append);
    child.on('error', error => {
      asynchronousError = error;
    });
    let outcome:
      | { code: number | null; signal: NodeJS.Signals | null }
      | undefined;
    const exited = new Promise<NonNullable<typeof outcome>>(done => {
      child.once('close', (code, signal) => {
        outcome = { code, signal };
        done(outcome);
      });
    });
    const stopCollector = async () => {
      stopping = true;
      if (!outcome) child.kill('SIGTERM');
      let stopped = await within(exited, 8_000);
      if (!stopped) {
        child.kill('SIGKILL');
        stopped = await within(exited, 3_000);
        throw new Error(
          `Collector required SIGKILL; exit=${JSON.stringify(stopped)}`,
        );
      }
      if (stopped.code !== 0) {
        throw new Error(
          `Collector shutdown failed: ${JSON.stringify(stopped)}`,
        );
      }
      if (asynchronousError) throw asynchronousError;
    };
    if (expectGuardRefusal) {
      let rejected = await within(exited, 8_000);
      if (!rejected) {
        child.kill('SIGKILL');
        rejected = await within(exited, 3_000);
        throw new Error(`Expected guard refusal before startup: ${output}`);
      }
      if (
        rejected.code === 0 ||
        !output.includes('managed configuration conflict') ||
        output.includes('Everything is ready.')
      ) {
        throw new Error(
          `Expected guard refusal, got ${JSON.stringify(rejected)}: ${output}`,
        );
      }
      // A real capture sink was listening throughout; no ingestion listener may
      // survive rejection and no payload may have reached any physical sink.
      if (captures.length !== 0)
        throw new Error('Rejected configuration exported telemetry');
      try {
        await post(httpPort, ingestionKey, { resourceLogs: [] });
        throw new Error('Rejected configuration still accepts ingestion');
      } catch (error) {
        if (!hasErrorCode(error, 'ECONNREFUSED')) throw error;
      }
      if (asynchronousError) throw asynchronousError;
      return captures;
    }
    const deadline = Date.now() + 25_000;
    const check = () => {
      if (asynchronousError) throw asynchronousError;
      if (outcome)
        throw new Error(
          `Collector exited unexpectedly: ${JSON.stringify(outcome)}`,
        );
      if (Date.now() >= deadline)
        throw new Error('Collector fixture exceeded 25s');
    };
    const waitFor: Fixture['waitFor'] = async (predicate, label) => {
      for (;;) {
        check();
        if (await predicate()) {
          check();
          return;
        }
        if (Date.now() >= deadline)
          throw new Error(`Timed out waiting for ${label}`);
        await pause(Math.min(25, Math.max(1, deadline - Date.now())));
      }
    };
    try {
      try {
        // Receivers can accept traffic before all pipelines have started and
        // before Collector installs its graceful SIGTERM handler.
        await waitFor(
          () => output.includes('Everything is ready.'),
          'Collector full startup',
        );
        await waitFor(async () => {
          try {
            await post(httpPort, ingestionKey, { resourceLogs: [] });
            return true;
          } catch (error) {
            if (hasErrorCode(error, 'ECONNREFUSED')) return false;
            throw error;
          }
        }, 'authenticated OTLP HTTP readiness');
        await exercise({
          captures,
          waitFor,
          sendSignal: async (signal, payload, credential = ingestionKey) => {
            check();
            await post(httpPort, credential, payload, signal);
            check();
          },
          send: async (marker, attributes = {}) => {
            check();
            await post(httpPort, ingestionKey, {
              resourceLogs: [
                {
                  resource: {
                    attributes: [
                      {
                        key: 'service.name',
                        value: { stringValue: 'managed-ingress-live' },
                      },
                    ],
                  },
                  scopeLogs: [
                    {
                      scope: { name: 'managed-ingress-live' },
                      logRecords: [
                        {
                          timeUnixNano: `${Date.now()}000000`,
                          body: { stringValue: marker },
                          attributes: Object.entries({
                            'service.instance.id':
                              'managed-ingress-live-source',
                            ...attributes,
                          }).map(([key, value]) => ({
                            key,
                            value: { stringValue: value },
                          })),
                        },
                      ],
                    },
                  ],
                },
              ],
            });
            check();
          },
          drain: async () => {
            const until = Date.now() + 500; // Five shortened baseline batch intervals.
            await waitFor(() => Date.now() >= until, 'baseline batch drain');
          },
        });
        check();
      } finally {
        await stopCollector();
      }
    } catch (error) {
      throw new Error(`${String(error)}\nCollector output:\n${output}`);
    }
    return captures;
  } finally {
    try {
      for (const socket of sockets) socket.destroy();
      await Promise.all([...reservations, sink].map(close));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
