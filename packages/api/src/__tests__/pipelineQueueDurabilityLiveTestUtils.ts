import { execFile as execFileCallback } from 'node:child_process';
import { createServer as createHttpsServer } from 'node:https';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import {
  execFile,
  otlpId,
  run,
  waitFor,
} from '@/__tests__/pipelineDeliveryLiveTestUtils';
import type { PipelineDefinition } from '@/pipelines/schema';

const exec = promisify(execFileCallback);
export const nonOtlpId = '70000000-0000-4000-8000-000000000001';

export const queueDefinition = (sinkPort: number): PipelineDefinition => ({
  schemaVersion: 1,
  version: 1,
  name: 'Persistent queue durability proof',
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
    { from: 'syslog-in', to: 'external-splunk' },
    { from: 'syslog-in', to: 'external-otlp' },
  ],
  destinations: [
    {
      destinationId: nonOtlpId,
      name: 'external-splunk',
      kind: 'splunk-hec',
      enabled: true,
      signals: ['logs'],
      endpoint: `https://otlp-sink.example.test:${sinkPort}/services/collector`,
      token: {
        secretRef: { kind: 'env', name: 'CLICKSEC_SPLUNK_TOKEN' },
      },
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

export const createOtlpSink = async (workspace: string, port: number) => {
  const received = { nonOtlp: [] as Buffer[], otlp: [] as Buffer[] };
  const { stdout: key } = await exec('openssl', [
    'pkey',
    '-in',
    `${workspace}/sink.key`,
  ]);
  const { stdout: cert } = await exec('openssl', [
    'x509',
    '-in',
    `${workspace}/sink.crt`,
  ]);
  let server: ReturnType<typeof createHttpsServer> | undefined;
  const start = async () => {
    server = createHttpsServer({ key, cert }, (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = Buffer.concat(chunks);
        const sinkKind = request.url?.startsWith('/services/collector')
          ? 'nonOtlp'
          : 'otlp';
        const decoded =
          request.headers['content-encoding'] === 'gzip'
            ? gunzipSync(body)
            : body;
        if (sinkKind === 'otlp') received.otlp.push(decoded);
        else received.nonOtlp.push(decoded);
        response.writeHead(200, {
          'content-type':
            sinkKind === 'otlp' ? 'application/x-protobuf' : 'application/json',
        });
        response.end(
          sinkKind === 'otlp' ? undefined : '{"text":"Success","code":0}',
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server?.once('error', reject);
      server?.listen(port, '0.0.0.0', resolve);
    });
  };
  const stop = async () => {
    if (server == null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server?.close(error => (error == null ? resolve() : reject(error))),
    );
    server = undefined;
  };
  await start();
  return { received, start, stop };
};

export const queueMetric = (
  metrics: string,
  metric: 'otelcol_exporter_queue_capacity' | 'otelcol_exporter_queue_size',
  exporterId: string,
) => {
  const line = metrics
    .split('\n')
    .find(
      candidate =>
        candidate.startsWith(`${metric}{`) &&
        candidate.includes(`exporter="${exporterId}"`),
    );
  return Number(line?.trim().split(/\s+/).at(-1) ?? Number.NaN);
};

const markerCounts = (bodies: readonly Buffer[], ids: string[]) =>
  new Map(
    ids.map(id => [
      id,
      bodies.filter(body => body.includes(Buffer.from(id))).length,
    ]),
  );

export const exactConvergence = async ({
  ids,
  nonOtlpReceived,
  otlpReceived,
}: {
  ids: string[];
  nonOtlpReceived: readonly Buffer[];
  otlpReceived: readonly Buffer[];
}) => {
  let otlp = new Map<string, number>();
  let nonOtlp = new Map<string, number>();
  await waitFor(async () => {
    otlp = markerCounts(otlpReceived, ids);
    nonOtlp = markerCounts(nonOtlpReceived, ids);
    return ids.every(
      id => (otlp.get(id) ?? 0) > 0 && (nonOtlp.get(id) ?? 0) > 0,
    );
  }, 120_000);
  const losses = ids.filter(
    id => (otlp.get(id) ?? 0) === 0 || (nonOtlp.get(id) ?? 0) === 0,
  );
  const duplicates = ids.filter(
    id => (otlp.get(id) ?? 0) > 1 || (nonOtlp.get(id) ?? 0) > 1,
  );
  return { otlp, nonOtlp, losses, duplicates };
};

export const volumeIdentity = (collector: string) =>
  run([
    'inspect',
    collector,
    '--format',
    '{{range .Mounts}}{{if eq .Destination "/var/lib/clicksec/queues/edge"}}{{.Name}}|{{.Destination}}{{end}}{{end}}',
  ]);

export const queueDiskKiB = async (collector: string) => {
  const output = await exec('docker', [
    'exec',
    collector,
    'du',
    '-sk',
    '/var/lib/clicksec/queues/edge',
  ]);
  return Number(output.stdout.trim().split(/\s+/)[0]);
};

export const collectorMetrics = (collector: string) =>
  run(['exec', collector, 'wget', '-qO-', 'http://127.0.0.1:8888/metrics']);

export const numberedIds = (phase: string, count: number) =>
  Array.from(
    { length: count },
    (_, index) =>
      `CLICKSEC-07B03-${phase}-${String(index + 1).padStart(4, '0')}`,
  );

export const createCertificate = (workspace: string) =>
  execFile('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    `${workspace}/sink.key`,
    '-out',
    `${workspace}/sink.crt`,
    '-days',
    '1',
    '-subj',
    '/CN=otlp-sink.example.test',
    '-addext',
    'subjectAltName=DNS:otlp-sink.example.test',
  ]);
