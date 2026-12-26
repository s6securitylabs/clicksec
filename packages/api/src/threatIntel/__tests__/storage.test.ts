import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { THREAT_INTEL } from '@/config';
import { cachedExport } from '@/threatIntel/exportCache';
import type { Indicator } from '@/threatIntel/indicators';
import {
  ensureIndicatorTable,
  ensureIngestCursorTable,
  indicatorClient,
  ingestCursorScope,
  queryIndicators,
  readIngestCursor,
  resetIndicatorTableBootstrap,
  writeIndicators,
  writeIngestCursor,
} from '@/threatIntel/storage';

jest.mock('@/config', () => ({
  CLICKHOUSE_HOST: 'http://unit.invalid:8123',
  THREAT_INTEL: { url: '', edlToken: 'synthetic-storage-token' },
}));
jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  createNativeClient: jest.fn(),
}));

const filters = { minConfidence: 0, max: 25, types: ['ipv4' as const] };
const row: Indicator = {
  value: '8.8.8.8',
  type: 'ipv4',
  source: 'misp',
  tags: [],
  confidence: 50,
  first_seen: '2026-10-26T00:00:00.000Z',
  last_seen: '2026-10-26T00:00:00.000Z',
  expires_at: '2026-11-25T00:00:00.000Z',
  misp_event_id: '',
  misp_attribute_uuid: '',
  to_ids: true,
};
function fakeClient() {
  return {
    command: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ json: async () => [] }),
    insert: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
  };
}
function useClient(client: ReturnType<typeof fakeClient>) {
  jest
    .mocked(createNativeClient)
    .mockReturnValue(
      client as unknown as ReturnType<typeof createNativeClient>,
    );
}
beforeEach(() => {
  jest.clearAllMocks();
  resetIndicatorTableBootstrap();
  THREAT_INTEL.url = '';
  THREAT_INTEL.edlToken = 'synthetic-storage-token';
});

it('uses FINAL, filters active IDS rows before cross-source dedupe, and binds every parameter', async () => {
  const client = fakeClient();
  useClient(client);
  const filters = {
    source: "misp' OR 1=1 --",
    minConfidence: 60,
    max: 25,
    types: ['ipv4' as const],
  };
  expect(await queryIndicators(filters)).toEqual([]);
  const options = client.query.mock.calls[0][0];
  expect(options.query).toMatch(/FROM default.threat_indicators AS i FINAL/);
  expect(options.query).toContain(
    'i.expires_at > now64(3) AND i.to_ids = true',
  );
  expect(options.query).toContain('GROUP BY i.value');
  expect(options.query).not.toContain(filters.source);
  expect(options.query_params).toEqual(filters);
  expect(client.close).toHaveBeenCalledTimes(1);
});

it('bootstraps the shared table before a fresh single-node export without telemetry tables or seeds', async () => {
  const client = fakeClient();
  let exists = false;
  client.command.mockImplementation(async () => {
    exists = true;
  });
  client.query.mockImplementation(async () => {
    if (!exists) throw new Error('synthetic missing table');
    return { json: async () => [] };
  });
  useClient(client);
  expect(await queryIndicators(filters)).toEqual([]);
  expect(client.command).toHaveBeenCalledTimes(1);
  expect(client.close).toHaveBeenCalledTimes(1);
  // Match the collector seed exactly, without making that bootstrap a dependency.
  const seed = readFileSync(
    resolve(
      __dirname,
      '../../../../../docker/otel-collector/schema/seed/00016_threat_indicators.sql',
    ),
    'utf8',
  );
  const normalize = (sql: string) =>
    sql
      .replace(/^--.*$/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/;$/, '');
  expect(normalize(client.command.mock.calls[0][0].query)).toBe(
    normalize(seed),
  );
  // Later exports in the same process skip the CREATE entirely.
  await queryIndicators(filters);
  await queryIndicators(filters);
  expect(client.command).toHaveBeenCalledTimes(1);
  expect(client.query).toHaveBeenCalledTimes(3);
  // A new process repeats the idempotent CREATE against an existing table.
  resetIndicatorTableBootstrap();
  await queryIndicators(filters);
  expect(client.command).toHaveBeenCalledTimes(2);
  expect(client.command.mock.calls[1][0].query).toMatch(
    /^CREATE TABLE IF NOT EXISTS default\.threat_indicators/,
  );
});

it('drops cached exports when new indicators are written, and not for an empty write', async () => {
  const client = fakeClient();
  useClient(client);
  const build = jest.fn(async () => ({
    body: `v${build.mock.calls.length}`,
    etag: '"synthetic"',
    contentType: 'text/plain; charset=utf-8',
  }));
  expect((await cachedExport('storage-test', build)).body).toBe('v1');
  await writeIndicators(indicatorClient(), []);
  expect((await cachedExport('storage-test', build)).body).toBe('v1');
  await writeIndicators(indicatorClient(), [row]);
  expect((await cachedExport('storage-test', build)).body).toBe('v2');
  expect(build).toHaveBeenCalledTimes(2);
});

it('closes the export client on bootstrap failure and retries on the next lifecycle', async () => {
  const client = fakeClient();
  client.command.mockRejectedValueOnce(
    new Error('synthetic bootstrap failure'),
  );
  useClient(client);
  await expect(queryIndicators(filters)).rejects.toThrow(
    'Threat intelligence query failed',
  );
  expect(client.query).not.toHaveBeenCalled();
  expect(client.close).toHaveBeenCalledTimes(1);
  await expect(queryIndicators(filters)).resolves.toEqual([]);
  expect(client.command).toHaveBeenCalledTimes(2);
  expect(client.query).toHaveBeenCalledTimes(1);
  expect(client.close).toHaveBeenCalledTimes(2);
});

it('performs no client creation, reads or writes when both intelligence settings are unset', async () => {
  THREAT_INTEL.edlToken = '';
  const client = fakeClient();
  useClient(client);
  expect(() => indicatorClient()).toThrow('Threat intelligence is disabled');
  await expect(queryIndicators(filters)).rejects.toThrow(
    'Threat intelligence is disabled',
  );
  await ensureIndicatorTable(
    client as unknown as ReturnType<typeof indicatorClient>,
  );
  await writeIndicators(
    client as unknown as ReturnType<typeof indicatorClient>,
    [row],
  );
  expect(createNativeClient).not.toHaveBeenCalled();
  expect(client.command).not.toHaveBeenCalled();
  expect(client.query).not.toHaveBeenCalled();
  expect(client.insert).not.toHaveBeenCalled();
});

describe('MISP page cursor', () => {
  const base = {
    source: 'misp',
    url: 'https://misp.example',
    window: '30d',
    pageSize: 1000,
  };

  it('keys the cursor by source, URL, window and page size only', () => {
    const scope = ingestCursorScope(base);
    expect(scope).toMatch(/^[0-9a-f]{64}$/);
    expect(ingestCursorScope({ ...base })).toBe(scope);
    for (const change of [
      { source: 'other' },
      { url: 'https://other.example' },
      { window: '7d' },
      { pageSize: 500 },
    ])
      expect(ingestCursorScope({ ...base, ...change })).not.toBe(scope);
    expect(
      ingestCursorScope({ ...base, apiKey: 'synthetic' } as typeof base),
    ).toBe(scope);
    expect(ingestCursorScope({ ...base, maxIndicators: 2000 })).toBe(scope);
    expect(ingestCursorScope({ ...base, maxIndicators: 1 })).not.toBe(scope);
  });

  it('creates its own small table and reads the newest row with bound parameters', async () => {
    const client = fakeClient();
    client.query.mockResolvedValue({
      json: async () => [{ next_page: '502' }],
    });
    const typed = client as unknown as ReturnType<typeof indicatorClient>;
    await ensureIngestCursorTable(typed);
    expect(client.command.mock.calls[0][0].query).toMatch(
      /^CREATE TABLE IF NOT EXISTS default\.threat_intel_ingest_cursors/,
    );
    expect(await readIngestCursor(typed, 'scope-x')).toBe(502);
    const options = client.query.mock.calls[0][0];
    expect(options.query).toMatch(/FINAL/);
    expect(options.query).not.toContain('scope-x');
    expect(options.query_params).toEqual({ scope: 'scope-x' });
  });

  it.each([[[]], [[{ next_page: '0' }]], [[{ next_page: 'x' }]]])(
    'reads page 1 when there is no usable saved page (%j)',
    async rows => {
      const client = fakeClient();
      client.query.mockResolvedValue({ json: async () => rows });
      expect(
        await readIngestCursor(
          client as unknown as ReturnType<typeof indicatorClient>,
          'scope-x',
        ),
      ).toBe(1);
    },
  );

  it('saves the next page as one row', async () => {
    const client = fakeClient();
    await writeIngestCursor(
      client as unknown as ReturnType<typeof indicatorClient>,
      'scope-x',
      7,
    );
    expect(client.insert).toHaveBeenCalledWith({
      table: 'default.threat_intel_ingest_cursors',
      values: [{ scope: 'scope-x', next_page: 7 }],
      format: 'JSONEachRow',
    });
  });
});

it('recreates a lost table after a read failure', async () => {
  const client = fakeClient();
  useClient(client);
  await queryIndicators(filters);
  client.query.mockRejectedValueOnce(new Error('synthetic lost table'));
  await expect(queryIndicators(filters)).rejects.toThrow(
    'Threat intelligence query failed',
  );
  await expect(queryIndicators(filters)).resolves.toEqual([]);
  expect(client.command).toHaveBeenCalledTimes(2);
});

it('allows ingestion to recreate a lost table after a write failure', async () => {
  const client = fakeClient();
  useClient(client);
  await ensureIndicatorTable(indicatorClient());
  client.insert.mockRejectedValueOnce(new Error('synthetic lost table'));
  await expect(writeIndicators(indicatorClient(), [row])).rejects.toThrow(
    'synthetic lost table',
  );
  await ensureIndicatorTable(indicatorClient());
  await expect(
    writeIndicators(indicatorClient(), [row]),
  ).resolves.toBeUndefined();
  expect(client.command).toHaveBeenCalledTimes(2);
});
