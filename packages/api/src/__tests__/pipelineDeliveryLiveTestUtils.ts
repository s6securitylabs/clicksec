import { execFile as execFileCallback, spawn } from 'node:child_process';
import { request } from 'node:http';
import net from 'node:net';
import { promisify } from 'node:util';

import type { CompiledCollectorConfig } from '@/pipelines/compiler';
import type { PipelineDefinition } from '@/pipelines/schema';

export const execFile = promisify(execFileCallback);
export const image =
  process.env.CLICKSEC_OTEL_IMAGE ??
  'clickhouse/clickstack-otel-collector:2.34.0';
export const clickhouseImage = 'clickhouse/clickhouse-server:26.5-alpine';
export const clickhouseId = '70000000-0000-4000-8000-000000000001';
export const otlpId = '70000000-0000-4000-8000-000000000002';

export const compiledDestinationRuntimeId = (
  compiled: Pick<CompiledCollectorConfig, 'meta'>,
  destinationId: string,
) => {
  const matches = compiled.meta.destinations.filter(
    destination => destination.destinationId === destinationId,
  );
  if (matches.length !== 1) {
    throw new Error('Expected one compiled destination runtime identity');
  }
  return matches[0].runtimeId;
};

export const run = async (args: string[]) =>
  (
    await execFile('docker', args, { maxBuffer: 4 * 1024 * 1024 })
  ).stdout.trim();

export const writeFixtureFile = async (filePath: string, contents: string) => {
  const writer = spawn('tee', [filePath], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  const diagnostics: Buffer[] = [];
  writer.stderr.on('data', chunk => diagnostics.push(Buffer.from(chunk)));
  writer.stdin.end(contents);
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    writer.once('error', reject);
    writer.once('close', resolve);
  });
  if (exitCode !== 0) {
    throw new Error(
      `Fixture file writer failed: ${Buffer.concat(diagnostics).toString('utf8')}`,
    );
  }
  await execFile('chmod', ['0644', filePath]);
};

export const waitFor = async (
  assertion: () => Promise<boolean>,
  timeoutMs = 30_000,
) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await assertion()) return;
    } catch {
      // Runtime dependencies may reject probes while their listeners start.
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Live delivery fixture timed out');
};

export const availablePort = async () => {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address == null || typeof address === 'string') {
    throw new Error('Expected an allocated TCP port');
  }
  await new Promise<void>((resolve, reject) =>
    server.close(error => (error == null ? resolve() : reject(error))),
  );
  return address.port;
};

export const sendOtlpLog = (port: number, marker: string) =>
  new Promise<void>((done, reject) => {
    const body = JSON.stringify({
      resourceLogs: [
        { scopeLogs: [{ logRecords: [{ body: { stringValue: marker } }] }] },
      ],
    });
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/logs',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      response => {
        response.resume();
        response.once('end', () =>
          response.statusCode === 200
            ? done()
            : reject(new Error(`OTLP ingress returned ${response.statusCode}`)),
        );
      },
    );
    req.once('error', reject);
    req.end(body);
  });

export const sendSyslog = async (port: number, marker: string) =>
  new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.end(
        `<14>1 ${new Date().toISOString()} edge clicksec - - - ${marker}\n`,
      );
    });
    socket.once('error', reject);
    socket.once('close', () => resolve());
  });

export const definition = (sinkPort: number): PipelineDefinition => ({
  schemaVersion: 1,
  version: 1,
  name: 'Live multi destination tracer',
  enabled: true,
  target: { role: 'edge' },
  sources: [
    {
      name: 'syslog-in',
      kind: 'syslog',
      listenPort: 5514,
      protocol: 'tcp',
      format: 'rfc5424',
    },
  ],
  processors: [],
  routes: [
    { from: 'syslog-in', to: 'clickhouse' },
    { from: 'syslog-in', to: 'external-otlp' },
  ],
  destinations: [
    {
      destinationId: clickhouseId,
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
    {
      destinationId: otlpId,
      name: 'external-otlp',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: `https://otlp-sink.example.test:${sinkPort}`,
    },
  ],
});
