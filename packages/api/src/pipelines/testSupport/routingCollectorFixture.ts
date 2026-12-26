import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';

import { parse as parseYaml } from 'yaml';

import type { CollectorConfig } from '@/pipelines/baseline';
import { attachManagedConfigContract } from '@/pipelines/managedConfigContract';
import {
  routingFixturePayload,
  type RoutingSourceLocation,
} from '@/pipelines/testSupport/routingFixturePayload';
import {
  createOwnedFileFixture,
  readCollectorBootstrapConfig,
} from '@/testSupport/ownedFileFixture';

export type CapturedValue = {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  kvlistValue?: { values: Array<{ key: string; value: CapturedValue }> };
};
export type CapturedRecord = {
  timeUnixNano?: string;
  body: { stringValue?: string };
  attributes: Array<{
    key: string;
    value: CapturedValue;
  }>;
};
export type RouteCapture = {
  sink: string;
  records: CapturedRecord[];
  resourceAttributes: CapturedRecord['attributes'][];
};
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));
const port = () =>
  new Promise<number>((done, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const value =
        typeof address === 'object' && address != null ? address.port : 0;
      server.close(error => (error ? reject(error) : done(value)));
    });
  });

export async function withRoutingCollector(
  binary: string,
  original: CollectorConfig,
  exercise: (fixture: {
    captures: RouteCapture[];
    available: Map<string, boolean>;
    sourcePorts: ReadonlyMap<string, number>;
    send: (
      body: string,
      attributes?: Record<string, string>,
      sourceLocation?: RoutingSourceLocation,
      eventTimeUnixNano?: string,
    ) => Promise<void>;
    sendPayload: (payload: unknown) => Promise<void>;
    syslog: (receiver: string, body: string) => Promise<void>;
    waitFor: (predicate: () => boolean) => Promise<void>;
  }) => Promise<void>,
  storageFixture?: Awaited<ReturnType<typeof createOwnedFileFixture>>,
) {
  const fixture = await createOwnedFileFixture('clicksec-routing-');
  const directory = fixture.directory;
  const captures: RouteCapture[] = [];
  const available = new Map<string, boolean>();
  const server = createServer((request, response) => {
    if (request.url === '/v1/opamp') {
      request.resume();
      response.writeHead(200).end();
      return;
    }
    const sink = request.url!.split('/')[1];
    if (available.get(sink) === false) {
      request.resume();
      response.writeHead(503).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const records = (payload.resourceLogs ?? []).flatMap(
          (resource: { scopeLogs: Array<{ logRecords: CapturedRecord[] }> }) =>
            resource.scopeLogs.flatMap(scope => scope.logRecords),
        );
        captures.push({
          sink,
          records,
          resourceAttributes: (payload.resourceLogs ?? []).map(
            (resource: {
              resource?: { attributes: CapturedRecord['attributes'] };
            }) => resource.resource?.attributes ?? [],
          ),
        });
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end('{}');
      } catch {
        response.writeHead(400).end();
      }
    });
  });
  const sockets = new Set<import('node:net').Socket>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (address == null || typeof address === 'string')
    throw new Error('capture port missing');
  let child: ReturnType<typeof spawn> | undefined;
  let output = '';
  let exit: number | null | undefined;
  try {
    const config = structuredClone(original);
    const httpPort = await port();
    config.receivers['otlp/hyperdx']!.protocols!.grpc.endpoint =
      `127.0.0.1:${await port()}`;
    config.receivers['otlp/hyperdx']!.protocols!.http.endpoint =
      `127.0.0.1:${httpPort}`;
    const sourcePorts = new Map<string, number>();
    for (const [id, receiver] of Object.entries(config.receivers)) {
      if (!id.startsWith('syslog/pipe-')) continue;
      const sourcePort = await port();
      sourcePorts.set(id, sourcePort);
      (receiver.tcp ?? receiver.udp).listen_address = `127.0.0.1:${sourcePort}`;
    }
    // Only test the managed graph; bootstrap pipelines need unrelated services.
    for (const id of Object.keys(config.service.pipelines))
      if (!id.startsWith('logs/pipe-'))
        Reflect.deleteProperty(config.service.pipelines, id);
    // Keep real bootstrap processor implementations, without its unrelated
    // baseline ClickHouse graph, which is covered by compiled-config tests.
    const bootstrap = parseYaml(await readCollectorBootstrapConfig());
    config.processors = { ...bootstrap.processors, ...config.processors };
    for (const id of Object.keys(config.exporters ?? {}))
      if (!id.startsWith('otlp_http/'))
        Reflect.deleteProperty(config.exporters!, id);
    Object.assign(config.service, {
      telemetry: { metrics: { level: 'none', readers: [] } },
    });
    config.extensions['opamp/fixture'] = {
      server: {
        http: {
          endpoint: `http://127.0.0.1:${address.port}/v1/opamp`,
          polling_interval: '1s',
        },
      },
    };
    config.service.extensions.push('opamp/fixture');
    for (const [id, extension] of Object.entries(config.extensions))
      if (id.startsWith('file_storage/'))
        extension.directory = join(
          storageFixture?.directory ?? directory,
          id.replaceAll('/', '-'),
        );
    for (const [id, exporter] of Object.entries(config.exporters ?? {})) {
      if (!id.startsWith('otlp_http/')) continue;
      const sink = id.endsWith('000000000001') ? 'a' : 'b';
      Object.assign(exporter, {
        endpoint: `http://127.0.0.1:${address.port}/${sink}`,
        encoding: 'json',
        compression: 'none',
        timeout: '1s',
      });
      if (exporter.retry_on_failure)
        Object.assign(exporter.retry_on_failure, {
          initial_interval: '100ms',
          max_interval: '200ms',
        });
    }
    attachManagedConfigContract(config);
    const file = join(directory, 'config.json');
    await fixture.write(file, JSON.stringify(config));
    child = spawn(resolve(binary), [`--config=file:${file}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '',
        CLICKSEC_GATEWAY_ID: 'routing-fixture',
        CLICKSEC_GATEWAY_INCARNATION: 'routing-fixture-instance',
        CLICKSEC_ROUTE_LITERAL_TEST: 'private-value-must-not-match',
      },
    });
    child.stdout!.on('data', data => {
      output = (output + data.toString()).slice(-32000);
    });
    child.stderr!.on('data', data => {
      output = (output + data.toString()).slice(-32000);
    });
    const exited = new Promise<void>(done =>
      child!.once('close', code => {
        exit = code;
        done();
      }),
    );
    const deadline = Date.now() + 25000;
    const waitFor = async (predicate: () => boolean) => {
      while (!predicate()) {
        if (exit !== undefined || Date.now() > deadline)
          throw new Error(`Collector failed: ${output}`);
        await pause(20);
      }
    };
    await waitFor(() => output.includes('Everything is ready.'));
    const sendPayload = (payload: unknown) =>
      new Promise<void>((done, reject) => {
        // The package setup mocks global fetch; use actual loopback HTTP.
        const request = httpRequest(
          `http://127.0.0.1:${httpPort}/v1/logs`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: 'routing-fixture-key',
            },
          },
          response => {
            response.resume();
            response.on('end', () =>
              response.statusCode === 200
                ? done()
                : reject(
                    new Error(`Collector ingress: ${response.statusCode}`),
                  ),
            );
          },
        );
        request.on('error', reject);
        request.setTimeout(5000, () =>
          request.destroy(new Error('Collector ingress timeout')),
        );
        request.end(JSON.stringify(payload));
      });
    await exercise({
      captures,
      available,
      sourcePorts,
      waitFor,
      sendPayload,
      send: (
        body,
        attributes = {},
        sourceLocation = 'record',
        eventTimeUnixNano,
      ) =>
        sendPayload(
          routingFixturePayload(
            body,
            attributes,
            sourceLocation,
            eventTimeUnixNano,
          ),
        ),
      syslog: (receiver, body) =>
        new Promise<void>((done, reject) => {
          const socket = createConnection(
            sourcePorts.get(receiver)!,
            '127.0.0.1',
          );
          socket.on('error', reject);
          socket.once('connect', () =>
            socket.end(
              `<34>1 2026-10-06T12:00:00Z fixture-host fixture-app - - - ${body}\n`,
              done,
            ),
          );
        }),
    });
    child.kill('SIGTERM');
    await new Promise<void>((done, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Collector shutdown timeout: ${output}`)),
        8000,
      );
      void exited.then(() => {
        clearTimeout(timeout);
        done();
      });
    });
    if (exit !== 0) throw new Error(`Collector exit ${exit}: ${output}`);
  } finally {
    if (child && exit === undefined) child.kill('SIGKILL');
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(done => server.close(() => done()));
    await fixture.close();
  }
}
