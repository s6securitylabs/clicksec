import { randomBytes } from 'node:crypto';
import { request } from 'node:http';

import {
  managedWriterForgedAttribute,
  managedWriterMarker,
  managedWriterMarkerPrefix,
  managedWriterMetricPayloads,
  managedWriterMetricTables,
} from '@/opamp/__tests__/managedWriterMetricFixture';

export { managedWriterMarkerPrefix };

type NativeClient = ReturnType<
  typeof import('@hyperdx/common-utils/dist/clickhouse/node').createNativeClient
>;

export const managedWriterSignalTables = [
  { key: 'logs', table: 'otel_logs', column: 'Body' },
  { key: 'sessions', table: 'hyperdx_sessions', column: 'Body' },
  { key: 'traces', table: 'otel_traces', column: 'SpanName' },
  ...managedWriterMetricTables,
] as const;

type ManagedWriterSignal = 'logs' | 'metrics' | 'traces';

export const managedWriterSignalPayloads = (
  prefix: string,
  foreignTeamId: string,
) => {
  const timestamp = (BigInt(Date.now()) * 1_000_000n).toString();
  const resource = {
    attributes: [
      { key: 'service.name', value: { stringValue: 'clicksec-writer-proof' } },
      managedWriterForgedAttribute(foreignTeamId),
    ],
  };
  return [
    {
      signal: 'logs',
      payload: {
        resourceLogs: [
          {
            resource,
            scopeLogs: [
              {
                scope: {},
                logRecords: [
                  {
                    timeUnixNano: timestamp,
                    body: { stringValue: managedWriterMarker(prefix, 'log') },
                    attributes: [managedWriterForgedAttribute(foreignTeamId)],
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    {
      signal: 'logs',
      payload: {
        resourceLogs: [
          {
            resource,
            scopeLogs: [
              {
                scope: {},
                logRecords: [
                  {
                    timeUnixNano: timestamp,
                    body: {
                      stringValue: managedWriterMarker(prefix, 'session'),
                    },
                    attributes: [
                      managedWriterForgedAttribute(foreignTeamId),
                      {
                        key: 'rr-web.event',
                        value: { stringValue: '2' },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    {
      signal: 'traces',
      payload: {
        resourceSpans: [
          {
            resource,
            scopeSpans: [
              {
                scope: {},
                spans: [
                  {
                    traceId: randomBytes(16).toString('hex'),
                    spanId: randomBytes(8).toString('hex'),
                    name: managedWriterMarker(prefix, 'trace'),
                    startTimeUnixNano: timestamp,
                    endTimeUnixNano: (
                      BigInt(timestamp) + 1_000_000n
                    ).toString(),
                    attributes: [managedWriterForgedAttribute(foreignTeamId)],
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    {
      signal: 'metrics',
      payload: {
        resourceMetrics: [
          {
            resource,
            scopeMetrics: [
              {
                scope: {},
                metrics: managedWriterMetricPayloads(
                  prefix,
                  timestamp,
                  foreignTeamId,
                ),
              },
            ],
          },
        ],
      },
    },
  ] satisfies { signal: ManagedWriterSignal; payload: unknown }[];
};

export const postManagedWriterSignals = async (
  port: number,
  token: string,
  prefix: string,
  foreignTeamId: string,
) =>
  Promise.all(
    managedWriterSignalPayloads(prefix, foreignTeamId).map(signal =>
      postManagedWriterSignal(port, token, signal),
    ),
  );

export const postManagedWriterSignal = (
  port: number,
  token: string,
  { signal, payload }: ReturnType<typeof managedWriterSignalPayloads>[number],
) =>
  new Promise<number>((resolve, reject) => {
    const body = JSON.stringify(payload);
    const outbound = request(
      {
        host: '127.0.0.1',
        port,
        path: `/v1/${signal}`,
        method: 'POST',
        headers: {
          authorization: token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      response => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
      },
    );
    outbound.setTimeout(5_000, () => outbound.destroy());
    outbound.once('error', reject);
    outbound.end(body);
  });

export const readManagedWriterSignalMarkers = async (
  admin: NativeClient,
  database: string,
) => {
  const readMarkers = async ({
    column,
    table,
  }: (typeof managedWriterSignalTables)[number]) => {
    const result = await admin.query({
      query: `SELECT ${column} AS marker FROM ${database}.${table} WHERE startsWith(toString(${column}), '${managedWriterMarkerPrefix}') ORDER BY marker`,
      format: 'JSONEachRow',
    });
    const rows = await result.json<{ marker: string }>();
    return rows.map(row => row.marker);
  };
  const [
    logs,
    sessions,
    traces,
    gauges,
    sums,
    histograms,
    exponentialHistograms,
    summaries,
  ] = await Promise.all(managedWriterSignalTables.map(readMarkers));
  return {
    logs,
    sessions,
    traces,
    gauges,
    sums,
    histograms,
    exponentialHistograms,
    summaries,
  };
};

export const expectedManagedWriterSignalMarkers = (
  ...prefixes: readonly string[]
) => ({
  logs: prefixes.map(prefix => managedWriterMarker(prefix, 'log')).sort(),
  sessions: prefixes
    .map(prefix => managedWriterMarker(prefix, 'session'))
    .sort(),
  traces: prefixes.map(prefix => managedWriterMarker(prefix, 'trace')).sort(),
  gauges: prefixes.map(prefix => managedWriterMarker(prefix, 'gauge')).sort(),
  sums: prefixes.map(prefix => managedWriterMarker(prefix, 'sum')).sort(),
  histograms: prefixes
    .map(prefix => managedWriterMarker(prefix, 'histogram'))
    .sort(),
  exponentialHistograms: prefixes
    .map(prefix => managedWriterMarker(prefix, 'exponential-histogram'))
    .sort(),
  summaries: prefixes
    .map(prefix => managedWriterMarker(prefix, 'summary'))
    .sort(),
});
