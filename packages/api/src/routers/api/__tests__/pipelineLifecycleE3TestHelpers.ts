import { request } from 'node:http';

import { z } from 'zod';

export const receiptListSchema = z
  .object({ receipts: z.array(z.unknown()).default([]) })
  .passthrough();

const destinationId = '80000000-0000-4000-8000-000000000003';

export const waitFor = async <T>(
  label: string,
  read: () => Promise<T | undefined>,
  timeout = 120_000,
) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value != null) return value;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`integrated lifecycle condition timed out: ${label}`);
};

export const pipelineDefinition = (
  name: string,
  kind: 'otlp-http' | 'clickhouse',
) => ({
  schemaVersion: 1,
  version: 1,
  name,
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'primary' }],
  destinations: [
    {
      name: 'primary',
      kind,
      destinationId,
      enabled: true,
      signals: ['logs'],
      ...(kind === 'otlp-http' ? { endpoint: 'managed-gateway' } : {}),
    },
  ],
});

export const otlpLog = (body: string, source: string) => ({
  resourceLogs: [
    {
      resource: { attributes: [] },
      scopeLogs: [
        {
          scope: { name: 'phase8-e3' },
          logRecords: [
            {
              timeUnixNano: '1788480000000000000',
              observedTimeUnixNano: '1788480000000000001',
              body: { stringValue: body },
              attributes: [
                {
                  key: 'service.instance.id',
                  value: { stringValue: source },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
});

export const postOtlp = (port: number, token: string, body: unknown) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const encoded = JSON.stringify(body);
    const outbound = request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/logs',
        method: 'POST',
        headers: {
          authorization: token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(encoded),
        },
      },
      response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.once('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    outbound.once('error', reject);
    outbound.end(encoded);
  });
