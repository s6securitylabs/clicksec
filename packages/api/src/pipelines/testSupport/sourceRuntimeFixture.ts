import { createSocket } from 'node:dgram';
import { createServer, request } from 'node:http';
import { createConnection } from 'node:net';

import { compileCollectorConfig } from '@/pipelines/compiler';
import {
  parsePipelineDefinition,
  type PipelineSource,
} from '@/pipelines/schema';
import type { CapturedRecord } from '@/pipelines/testSupport/routingCollectorFixture';

export const sourceFixtureConfig = (
  source: PipelineSource,
  pipelineId = 'source-runtime',
) =>
  compileCollectorConfig({
    team: {
      id: '507f1f77bcf86cd799439011',
      apiKey: 'routing-fixture-key',
      collectorAuthenticationEnforced: true,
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
    mode: 'delivery',
    pipelines: [
      {
        id: pipelineId,
        definition: parsePipelineDefinition({
          schemaVersion: 1,
          version: 1,
          name: 'Actual source runtime',
          enabled: true,
          target: { role: 'edge' },
          sources: [source],
          processors: [],
          destinations: [
            {
              destinationId: '60000000-0000-4000-8000-000000000001',
              name: 'gateway',
              kind: 'otlp-http',
              endpoint: 'managed-gateway',
              enabled: true,
              signals: ['logs'],
            },
          ],
          routes: [{ from: source.name, to: 'gateway' }],
        }),
      },
    ],
  }).config;

export const recordAttributes = (record: CapturedRecord) =>
  Object.fromEntries(
    record.attributes.map(item => [
      item.key,
      item.value.stringValue ?? item.value.intValue,
    ]),
  );

export const allocateSourcePort = () =>
  new Promise<number>((done, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address == null || typeof address === 'string')
        return reject(new Error('Missing source port'));
      server.close(error => (error ? reject(error) : done(address.port)));
    });
  });

export const sendSyslogLine = (
  port: number,
  protocol: 'tcp' | 'udp',
  line: string,
) =>
  new Promise<void>((done, reject) => {
    if (protocol === 'tcp') {
      const socket = createConnection(port, '127.0.0.1');
      socket.on('error', reject);
      socket.once('connect', () => socket.end(`${line}\n`, done));
    } else {
      const socket = createSocket('udp4');
      socket.once('error', error => {
        socket.close();
        reject(error);
      });
      socket.send(Buffer.from(line), port, '127.0.0.1', error => {
        socket.close();
        if (error) reject(error);
        else done();
      });
    }
  });

export const postWebhook = (port: number, path: string, body: string) =>
  new Promise<number>((done, reject) => {
    const pending = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      response => {
        response.resume();
        response.on('end', () => done(response.statusCode ?? 0));
      },
    );
    pending.on('error', reject);
    pending.setTimeout(5000, () =>
      pending.destroy(new Error('Source HTTP timeout')),
    );
    pending.end(body);
  });
