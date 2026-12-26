import { execFile as execFileCallback } from 'node:child_process';
import { createServer as createHttpsServer } from 'node:https';
import net from 'node:net';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import type { PipelineDefinition } from '@/pipelines/schema';

const exec = promisify(execFileCallback);

export const clickhouseThreeSinkId = '80000000-0000-4000-8000-000000000001';
export const otlpThreeSinkId = '80000000-0000-4000-8000-000000000002';
export const splunkThreeSinkId = '80000000-0000-4000-8000-000000000003';

export const threeSinkDefinition = (
  otlpPort: number,
  splunkPort: number,
): PipelineDefinition => ({
  schemaVersion: 1,
  version: 1,
  name: 'Exact three-sink convergence proof',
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
    { from: 'syslog-in', to: 'external-splunk' },
  ],
  destinations: [
    {
      destinationId: clickhouseThreeSinkId,
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs'],
    },
    {
      destinationId: otlpThreeSinkId,
      name: 'external-otlp',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: `https://otlp-sink.example.test:${otlpPort}`,
    },
    {
      destinationId: splunkThreeSinkId,
      name: 'external-splunk',
      kind: 'splunk-hec',
      enabled: true,
      signals: ['logs'],
      endpoint: `https://splunk-sink.example.test:${splunkPort}/services/collector`,
      token: {
        secretRef: { kind: 'env', name: 'CLICKSEC_SPLUNK_TOKEN' },
      },
    },
  ],
});

type SinkKind = 'otlp' | 'splunk';

export const createExternalSink = async (
  workspace: string,
  port: number,
  kind: SinkKind,
) => {
  const accepted: Buffer[] = [];
  const rejected: Buffer[] = [];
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
  let rejecting = false;
  let acknowledgedRequests = 0;
  let rejectedRequests = 0;
  const server = createHttpsServer({ key, cert }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const decoded =
        request.headers['content-encoding'] === 'gzip'
          ? gunzipSync(body)
          : body;
      if (rejecting) {
        if (rejectedRequests === 0) {
          rejected.push(decoded);
          rejectedRequests += 1;
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end('{"text":"Unavailable","code":9}');
        }
        return;
      }
      accepted.push(decoded);
      acknowledgedRequests += 1;
      response.writeHead(200, {
        'content-type':
          kind === 'otlp' ? 'application/x-protobuf' : 'application/json',
      });
      response.end(kind === 'otlp' ? undefined : '{"text":"Success","code":0}');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });
  const stop = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error == null ? resolve() : reject(error))),
    );
  };
  return {
    accepted,
    rejected,
    get acknowledgedRequests() {
      return acknowledgedRequests;
    },
    get rejectedRequests() {
      return rejectedRequests;
    },
    setRejecting(value: boolean) {
      rejecting = value;
    },
    stop,
  };
};

export const markerCounts = (
  bodies: readonly Buffer[],
  ids: readonly string[],
) =>
  new Map(
    ids.map(id => [
      id,
      bodies.filter(body => body.includes(Buffer.from(id))).length,
    ]),
  );

export const numberedThreeSinkIds = (stage: string, count: number) =>
  Array.from(
    { length: count },
    (_, index) =>
      `CLICKSEC-07B08-${stage}-${String(index + 1).padStart(4, '0')}`,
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
    '/CN=clicksec-three-sink.example.test',
    '-addext',
    'subjectAltName=DNS:otlp-sink.example.test,DNS:splunk-sink.example.test',
  ]);

export const canBindPort = async (port: number) => {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    return true;
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
};
