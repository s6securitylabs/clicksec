import express from 'express';
import request from 'supertest';

import { validateUserAccessKey } from '@/middleware/auth';
import router from '@/routers/external-api/v2/threatIntel';
import { clearExportCache } from '@/threatIntel/exportCache';
import type { ExportIndicator } from '@/threatIntel/indicators';
import { queryIndicators } from '@/threatIntel/storage';

jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  THREAT_INTEL: {
    edlToken: 'synthetic-edl-token',
    maxIndicators: 10,
    allowlist: ['good.test', '1.1.1.1'],
  },
}));
jest.mock('@/threatIntel/storage', () => ({ queryIndicators: jest.fn() }));
jest.mock('@/middleware/auth', () => ({
  validateUserAccessKey: jest.fn((req, res, next) =>
    req.get('Authorization') === 'Bearer synthetic-user-key'
      ? next()
      : res.sendStatus(401),
  ),
}));

const app = express();
app.use('/api/v2/threat-intel', router);
// An EDL token must not authenticate unrelated routes.
app.get('/api/v2/other', validateUserAccessKey, (_req, res) =>
  res.sendStatus(200),
);
const base = '/api/v2/threat-intel';
const row = (
  value = '8.8.8.8',
  type: ExportIndicator['type'] = 'ipv4',
): ExportIndicator => ({
  value,
  type,
  source: 'misp',
  confidence: 80,
  first_seen: '2026-10-01T00:00:00.000Z',
  last_seen: '2026-10-25T00:00:00.000Z',
  expires_at: '2026-11-24T00:00:00.000Z',
  ingested_at: '2026-10-26T00:00:00.000Z',
});
beforeEach(() => {
  jest.clearAllMocks();
  clearExportCache();
  jest.mocked(queryIndicators).mockResolvedValue([row()]);
});

it.each(['header', 'query'])(
  'accepts an EDL token in the %s and returns plain text/cache metadata',
  async mode => {
    const get = request(app).get(
      `${base}/edl/ip.txt${mode === 'query' ? '?token=synthetic-edl-token' : ''}`,
    );
    if (mode === 'header')
      void get.set('Authorization', 'Bearer synthetic-edl-token');
    const response = await get;
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.text).toBe('8.8.8.8\n');
    expect(response.headers['cache-control']).toBe('private, max-age=300');
    expect(response.headers['last-modified']).toBe(
      'Mon, 26 Oct 2026 00:00:00 GMT',
    );
    expect(response.headers.etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect(validateUserAccessKey).not.toHaveBeenCalled();
  },
);
it.each(['', '?token=wrong-token', '?token=wrong&token=synthetic-edl-token'])(
  'refuses missing/invalid/duplicate query credentials (%s)',
  async query => {
    const response = await request(app).get(`${base}/edl/ip.txt${query}`);
    expect(response.status).toBe(401);
    expect(queryIndicators).not.toHaveBeenCalled();
  },
);
it('refuses a wrong bearer token and accepts an existing user API key through its middleware', async () => {
  expect(
    (
      await request(app)
        .get(`${base}/edl/ip.txt`)
        .set('Authorization', 'Bearer wrong-token')
    ).status,
  ).toBe(401);
  expect(
    (
      await request(app)
        .get(`${base}/edl/ip.txt`)
        .set('Authorization', 'Bearer synthetic-user-key')
    ).status,
  ).toBe(200);
  expect(validateUserAccessKey).toHaveBeenCalledTimes(2);
});
it('only grants GET access on the dedicated endpoints', async () => {
  expect(
    (await request(app).get('/api/v2/other?token=synthetic-edl-token')).status,
  ).toBe(401);
  expect(
    (
      await request(app)
        .get('/api/v2/other')
        .set('Authorization', 'Bearer synthetic-edl-token')
    ).status,
  ).toBe(401);
  expect(
    (await request(app).post(`${base}/export.csv?token=synthetic-edl-token`))
      .status,
  ).toBe(404);
  expect(
    (await request(app).head(`${base}/edl/ip.txt?token=synthetic-edl-token`))
      .status,
  ).toBe(405);
  expect(queryIndicators).not.toHaveBeenCalled();
});
it.each(['strong', 'weak', 'list', 'wildcard'])(
  'returns 304 for a matching %s If-None-Match',
  async mode => {
    const url = `${base}/edl/ip.txt?token=synthetic-edl-token`;
    const initial = await request(app).get(url);
    const tag = initial.headers.etag;
    const response = await request(app)
      .get(url)
      .set(
        'If-None-Match',
        mode === 'strong'
          ? tag
          : mode === 'weak'
            ? `W/${tag}`
            : mode === 'list'
              ? `"other", ${tag}`
              : '*',
      );
    expect(response.status).toBe(304);
    expect(response.text).toBe('');
    expect(response.headers.etag).toBe(tag);
  },
);
it.each([
  '?max=0',
  '?max=11',
  '?max=1.2',
  '?max=-1',
  '?max=1e1',
  '?max[]=2',
  '?min_confidence=101',
  '?min_confidence=-1',
  '?min_confidence=bad',
  '?type=url',
])('validates EDL parameters (%s)', async query => {
  const response = await request(app).get(
    `${base}/edl/ip.txt${query}&token=synthetic-edl-token`,
  );
  expect(response.status).toBe(400);
  expect(queryIndicators).not.toHaveBeenCalled();
});
it('passes validated filters and suppresses reserved/allowlisted values and duplicates', async () => {
  jest
    .mocked(queryIndicators)
    .mockResolvedValue([
      row(),
      row(),
      row('1.1.1.1'),
      row('10.1.1.1'),
      row('2606:4700::1', 'ipv6'),
    ]);
  const response = await request(app).get(
    `${base}/edl/ip.txt?source=misp&min_confidence=70&max=4&token=synthetic-edl-token`,
  );
  expect(response.status).toBe(200);
  expect(response.text).toBe('8.8.8.8\n');
  expect(queryIndicators).toHaveBeenCalledWith({
    source: 'misp',
    minConfidence: 70,
    max: 4,
    types: ['ipv4', 'cidr'],
  });
});
it.each([
  ['ipv6', row('2606:4700::1', 'ipv6'), '2606:4700::1\n'],
  ['domain', row('BAD.example.', 'domain'), 'bad.example\n'],
  [
    'url',
    row('https://BAD.example:8443/path', 'url'),
    'bad.example:8443/path\n',
  ],
] as const)('serves %s EDL', async (kind, indicator, expected) => {
  jest.mocked(queryIndicators).mockResolvedValue([indicator]);
  const response = await request(app).get(
    `${base}/edl/${kind}.txt?token=synthetic-edl-token`,
  );
  expect(response.status).toBe(200);
  expect(response.text).toBe(expected);
});
it('exports CSV with type filtering, quoting and allowlist matching on URL hosts', async () => {
  jest
    .mocked(queryIndicators)
    .mockResolvedValue([
      row('https://bad.example/path?x="a,b"', 'url'),
      row('https://sub.good.test/path', 'url'),
    ]);
  const response = await request(app).get(
    `${base}/export.csv?type=url&token=synthetic-edl-token`,
  );
  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
  expect(response.text).toContain('"https://bad.example/path?x=""a,b"""');
  expect(response.text).not.toContain('good.test');
  expect(queryIndicators).toHaveBeenCalledWith({
    minConfidence: 0,
    max: 10,
    types: ['url'],
  });
});
it('does not expose storage errors', async () => {
  jest
    .mocked(queryIndicators)
    .mockRejectedValue(new Error('synthetic-storage-secret'));
  const response = await request(app).get(
    `${base}/edl/ip.txt?token=synthetic-edl-token`,
  );
  expect(response.status).toBe(503);
  expect(response.text).not.toContain('synthetic-storage-secret');
});

describe('export cost', () => {
  const url = `${base}/edl/ip.txt?token=synthetic-edl-token`;

  it('serves repeated polls of the same list from one storage query', async () => {
    const first = await request(app).get(url);
    const second = await request(app)
      .get(url)
      .set('Authorization', 'Bearer synthetic-user-key');
    expect(second.status).toBe(200);
    expect(second.text).toBe(first.text);
    expect(second.headers.etag).toBe(first.headers.etag);
    expect(second.headers['last-modified']).toBe(
      first.headers['last-modified'],
    );
    expect(queryIndicators).toHaveBeenCalledTimes(1);
  });

  it('shares one build between concurrent identical requests', async () => {
    let release!: () => void;
    jest.mocked(queryIndicators).mockImplementation(
      () =>
        new Promise(resolve => {
          release = () => resolve([row()]);
        }),
    );
    const pending = Promise.all([1, 2, 3].map(() => request(app).get(url)));
    await new Promise(resolve => setTimeout(resolve, 50));
    release();
    const responses = await pending;
    expect(responses.map(response => response.text)).toEqual([
      '8.8.8.8\n',
      '8.8.8.8\n',
      '8.8.8.8\n',
    ]);
    expect(queryIndicators).toHaveBeenCalledTimes(1);
  });

  it('keeps different lists and filters apart', async () => {
    jest
      .mocked(queryIndicators)
      .mockImplementation(async filters =>
        filters.minConfidence >= 50
          ? [row('9.9.9.9')]
          : [row('8.8.8.8'), row('example.org', 'domain')],
      );
    const ip = await request(app).get(url);
    const strict = await request(app).get(`${url}&min_confidence=50`);
    const domain = await request(app).get(
      `${base}/edl/domain.txt?token=synthetic-edl-token`,
    );
    const csv = await request(app).get(
      `${base}/export.csv?token=synthetic-edl-token`,
    );
    expect(ip.text).toBe('8.8.8.8\n');
    expect(strict.text).toBe('9.9.9.9\n');
    expect(domain.text).toBe('example.org\n');
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(queryIndicators).toHaveBeenCalledTimes(4);
  });

  it('never serves a cached list to an unauthenticated caller', async () => {
    await request(app).get(url);
    const response = await request(app).get(`${base}/edl/ip.txt`);
    expect(response.status).toBe(401);
    expect(response.text).not.toContain('8.8.8.8');
  });

  it('does not cache a failed build', async () => {
    jest
      .mocked(queryIndicators)
      .mockRejectedValueOnce(new Error('synthetic outage'))
      .mockResolvedValue([row()]);
    expect((await request(app).get(url)).status).toBe(503);
    const recovered = await request(app).get(url);
    expect(recovered.status).toBe(200);
    expect(recovered.text).toBe('8.8.8.8\n');
    expect(queryIndicators).toHaveBeenCalledTimes(2);
  });

  it('rebuilds after the cache is cleared by an ingestion write', async () => {
    await request(app).get(url);
    jest.mocked(queryIndicators).mockResolvedValue([row('9.9.9.9')]);
    clearExportCache();
    expect((await request(app).get(url)).text).toBe('9.9.9.9\n');
    expect(queryIndicators).toHaveBeenCalledTimes(2);
  });
});
