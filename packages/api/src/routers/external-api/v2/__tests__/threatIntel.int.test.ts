import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import express from 'express';
import request from 'supertest';

import router from '@/routers/external-api/v2/threatIntel';
import type { Indicator } from '@/threatIntel/indicators';
import {
  indicatorClient,
  queryIndicators,
  writeIndicators,
} from '@/threatIntel/storage';

jest.mock('@/config', () => {
  const config = jest.requireActual('@/config');
  return {
    ...config,
    THREAT_INTEL: {
      ...config.THREAT_INTEL,
      edlToken: 'synthetic-int-edl-token',
    },
  };
});
jest.mock('@/middleware/auth', () => ({
  validateUserAccessKey: (_req, res) => res.sendStatus(401),
}));

// Managed Docker harness owns the server and destroys its fixtures. Unit tests
// cover this same router with a mocked query layer and no Docker dependency.
const app = express();
app.use('/api/v2/threat-intel', router);
let client: ReturnType<typeof indicatorClient>;
const source = 'threat-intel-integration';
const indicator = (
  value: string,
  overrides: Partial<Indicator> = {},
): Indicator => ({
  value,
  type: 'ipv4',
  source,
  tags: [],
  confidence: 50,
  first_seen: new Date(Date.now() - 86400000).toISOString(),
  last_seen: new Date(Date.now() - 10000).toISOString(),
  expires_at: new Date(Date.now() + 86400000).toISOString(),
  misp_event_id: 'synthetic-event',
  misp_attribute_uuid: value,
  to_ids: true,
  ...overrides,
});
beforeAll(async () => {
  client = indicatorClient();
  const sql = readFileSync(
    resolve(
      process.cwd(),
      '../../docker/otel-collector/schema/seed/00016_threat_indicators.sql',
    ),
    'utf8',
  ).replace(/^--.*$/gm, '');
  await client.command({ query: sql });
  await client.command({ query: sql });
  await writeIndicators(client, [
    indicator('8.8.8.8'),
    indicator('1.1.1.1'),
    indicator('10.1.1.1'),
    indicator('9.9.9.9'),
    indicator('8.8.4.4', { to_ids: false }),
  ]);
  await writeIndicators(client, [
    indicator('8.8.8.8', {
      last_seen: new Date().toISOString(),
      confidence: 80,
    }),
    indicator('1.1.1.1', {
      last_seen: new Date().toISOString(),
      to_ids: false,
    }),
    indicator('9.9.9.9', {
      last_seen: new Date().toISOString(),
      expires_at: new Date(Date.now() - 1000).toISOString(),
    }),
  ]);
});
afterAll(async () => {
  await client?.close();
});

it('reads current versions with FINAL before expiry and to_ids filters', async () => {
  const rows = await queryIndicators({
    source,
    minConfidence: 0,
    max: 100,
    types: ['ipv4'],
  });
  expect(rows.map(row => row.value)).toEqual(['10.1.1.1', '8.8.8.8']);
  expect(rows.find(row => row.value === '8.8.8.8')?.confidence).toBe(80);
});
it('exports active public IPs through the router and supports cache validation', async () => {
  const url = `/api/v2/threat-intel/edl/ip.txt?source=${source}&token=synthetic-int-edl-token`;
  const response = await request(app).get(url);
  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
  expect(response.text).toBe('8.8.8.8\n');
  expect(response.headers['last-modified']).toBeDefined();
  const cached = await request(app)
    .get(url)
    .set('If-None-Match', response.headers.etag);
  expect(cached.status).toBe(304);
  expect(cached.text).toBe('');
});
it('rejects missing and invalid export tokens', async () => {
  for (const query of ['', '?token=incorrect']) {
    expect(
      (await request(app).get(`/api/v2/threat-intel/edl/ip.txt${query}`))
        .status,
    ).toBe(401);
  }
});
it('deduplicates across sources and applies parameterised confidence/type filters', async () => {
  await writeIndicators(client, [
    indicator('8.8.8.8', { source: `${source}-other`, confidence: 90 }),
  ]);
  const rows = await queryIndicators({
    minConfidence: 85,
    max: 10,
    types: ['ipv4'],
  });
  expect(rows.filter(row => row.value === '8.8.8.8')).toHaveLength(1);
  expect(rows.find(row => row.value === '8.8.8.8')?.source).toBe(
    `${source}-other`,
  );
});
