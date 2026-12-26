import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { serializeError } from 'serialize-error';

import { parseThreatIntelConfig } from '@/threatIntel/config';
import type { Indicator } from '@/threatIntel/indicators';
import { ingestMisp, MispIngestError } from '@/threatIntel/misp';

const syntheticKey = 'synthetic-misp-credential';
let server: Server;
afterEach(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
});

async function listen(handler: RequestListener) {
  server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return parseThreatIntelConfig({
    THREAT_INTEL_MISP_URL: `http://127.0.0.1:${port}`,
    THREAT_INTEL_MISP_API_KEY: syntheticKey,
    THREAT_INTEL_PAGE_SIZE: '2',
  });
}

it('asks for sorted pages only when a snapshot feed is named', async () => {
  const orders: unknown[] = [];
  const config = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    orders.push(JSON.parse(Buffer.concat(chunks).toString()).order);
    res.setHeader('X-Result-Count', 0);
    res.end(JSON.stringify({ response: { Attribute: [] } }));
  });
  await ingestMisp(config, async () => {});
  await ingestMisp({ ...config, snapshotEvents: ['12'] }, async () => {});
  expect(orders).toEqual([undefined, 'Attribute.id asc']);
});

it('posts authenticated restSearch pages to a local MISP server and batches mapped rows', async () => {
  const requests: {
    path: string;
    method?: string;
    authorized: boolean;
    body: Record<string, unknown>;
  }[] = [];
  const config = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({
      path: req.url!,
      method: req.method,
      authorized: req.headers.authorization === syntheticKey,
      body,
    });
    const pages = [
      [
        { type: 'ip-dst|port', value: '8.8.8.8|443' },
        { type: 'domain|ip', value: 'EVIL.example.|1.1.1.1' },
      ],
      [
        { type: 'filename|sha256', value: `bad.exe|${'A'.repeat(64)}` },
        { type: 'unknown', value: 'skip' },
      ],
      [{ type: 'ip-src', value: '2606:4700::1111' }],
    ];
    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'X-Result-Count',
      (pages[Number(body.page) - 1] ?? []).length,
    );
    res.end(
      JSON.stringify({
        response: {
          Attribute: (pages[Number(body.page) - 1] ?? []).map(a => ({
            ...a,
            timestamp: '1793000000',
            to_ids: '1',
          })),
        },
      }),
    );
  });
  const rows: Indicator[] = [];
  const stats = await ingestMisp(config, async batch => {
    rows.push(...batch);
  });
  expect(stats).toEqual({ pages: 4, examined: 5, inserted: 4, skipped: 1 });
  expect(rows.map(({ type, value }) => ({ type, value }))).toEqual([
    { type: 'ipv4', value: '8.8.8.8' },
    { type: 'domain', value: 'evil.example' },
    { type: 'sha256', value: 'a'.repeat(64) },
    { type: 'ipv6', value: '2606:4700::1111' },
  ]);
  requests.forEach((request, index) =>
    expect(request).toEqual({
      path: '/attributes/restSearch',
      method: 'POST',
      authorized: true,
      body: {
        returnFormat: 'json',
        to_ids: 1,
        last: '30d',
        enforceWarninglist: 1,
        deleted: 0,
        limit: 2,
        page: index + 1,
      },
    }),
  );
});

it('advances across runs when the indicator cap is smaller than a configured page', async () => {
  const requests: { page: number; limit: number }[] = [];
  const config = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ page: body.page, limit: body.limit });
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        response: {
          Attribute: [
            {
              type: 'domain',
              value: `page${body.page}.example`,
              timestamp: '1793000000',
              to_ids: true,
            },
          ],
        },
      }),
    );
  });
  config.maxIndicators = 1;
  const progress = { nextPage: 1, wrapped: false };
  const rows: Indicator[] = [];
  for (let run = 0; run < 2; run++)
    await ingestMisp(
      config,
      async batch => {
        rows.push(...batch);
      },
      {
        startPage: progress.nextPage,
        progress,
      },
    );
  expect(requests).toEqual([
    { page: 1, limit: 1 },
    { page: 2, limit: 1 },
  ]);
  expect(rows.map(row => row.value)).toEqual([
    'page1.example',
    'page2.example',
  ]);
  expect(progress.nextPage).toBe(3);
});

it('continues after MISP 2.5 warninglist filtering leaves 998 of 1000 attributes on page one', async () => {
  const requests: Record<string, unknown>[] = [];
  const counts = [998, 1000, 1000, 0];
  const config = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    expect(req.headers.authorization).toBe(syntheticKey);
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/attributes/restSearch');
    requests.push(body);
    const page = Number(body.page);
    const count = counts[page - 1];
    if (count === undefined) throw new Error('Unexpected extra MISP page');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Result-Count', page <= 3 ? '1000' : '0');
    res.setHeader('X-Skipped-Elements-Count', page === 1 ? '2' : '0');
    res.end(
      JSON.stringify({
        response: {
          Attribute: Array.from({ length: count }, (_, i) => ({
            type: 'domain',
            value: `page${page}-${i}.example`,
            timestamp: '1793000000',
            to_ids: '1',
          })),
        },
      }),
    );
  });
  config.pageSize = 1000;
  const batches: Indicator[][] = [];
  expect(
    await ingestMisp(config, async rows => {
      batches.push(rows);
    }),
  ).toEqual({ pages: 4, examined: 2998, inserted: 2998, skipped: 0 });
  expect(batches.map(rows => rows.length)).toEqual([998, 1000, 1000]);
  expect(batches[2][999].value).toBe('page3-999.example');
  expect(requests).toEqual(
    counts.map((_, i) => ({
      returnFormat: 'json',
      to_ids: 1,
      last: '30d',
      enforceWarninglist: 1,
      deleted: 0,
      limit: 1000,
      page: i + 1,
    })),
  );
});

it('continues after a wholly filtered MISP page with a positive native result count', async () => {
  const requests: Record<string, unknown>[] = [];
  const config = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    expect(req.headers.authorization).toBe(syntheticKey);
    const page = Number(body.page);
    res.setHeader(
      'X-Result-Count',
      page === 1 ? '1000' : page === 2 ? '1' : '0',
    );
    res.setHeader('X-Skipped-Elements-Count', page === 1 ? '1000' : '0');
    res.end(
      JSON.stringify({
        response: {
          Attribute:
            page === 2
              ? [
                  {
                    type: 'domain',
                    value: 'after-filtered.example',
                    timestamp: '1793000000',
                    to_ids: '1',
                  },
                ]
              : [],
        },
      }),
    );
  });
  config.pageSize = 1000;
  config.maxIndicators = 4000;
  const rows: Indicator[] = [];
  expect(
    await ingestMisp(config, async batch => {
      rows.push(...batch);
    }),
  ).toEqual({
    pages: 3,
    examined: 1,
    inserted: 1,
    skipped: 0,
  });
  expect(rows.map(row => row.value)).toEqual(['after-filtered.example']);
  expect(requests).toEqual(
    [1, 2, 3].map(page => ({
      returnFormat: 'json',
      to_ids: 1,
      last: '30d',
      enforceWarninglist: 1,
      deleted: 0,
      limit: 1000,
      page,
    })),
  );
});

it('stops at an empty MISP page with native count zero', async () => {
  let requests = 0;
  const config = await listen((_req, res) => {
    requests++;
    res.setHeader('X-Result-Count', '0');
    res.end(JSON.stringify({ response: { Attribute: [] } }));
  });
  const write = jest.fn();
  expect(await ingestMisp(config, write)).toEqual({
    pages: 1,
    examined: 0,
    inserted: 0,
    skipped: 0,
  });
  expect(requests).toBe(1);
  expect(write).not.toHaveBeenCalled();
});

it.each(
  [
    undefined,
    '',
    '-1',
    '-0',
    '+0',
    '00',
    '0.0',
    '0e0',
    'NaN',
    'Infinity',
    '9007199254740992',
    '3',
    '0, 0',
    ['0', '0'],
    syntheticKey,
  ].map(header => ({ header })),
)(
  'bounds scanning with missing or invalid native count $header without losing later rows',
  async ({ header }) => {
    const requests: Record<string, unknown>[] = [];
    const config = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      if (header !== undefined) res.setHeader('X-Result-Count', header);
      res.end(
        JSON.stringify({
          response: {
            Attribute:
              body.page === 2
                ? [
                    {
                      type: 'domain',
                      value: 'after-unknown-count.example',
                      timestamp: '1793000000',
                      to_ids: '1',
                    },
                  ]
                : [],
          },
        }),
      );
    });
    config.maxIndicators = 6;
    const rows: Indicator[] = [];
    expect(
      await ingestMisp(config, async batch => {
        rows.push(...batch);
      }),
    ).toEqual({
      pages: 4,
      examined: 1,
      inserted: 1,
      skipped: 0,
    });
    expect(rows.map(row => row.value)).toEqual(['after-unknown-count.example']);
    expect(requests).toEqual(
      [1, 2, 3, 4].map(page => ({
        returnFormat: 'json',
        to_ids: 1,
        last: '30d',
        enforceWarninglist: 1,
        deleted: 0,
        limit: 2,
        page,
      })),
    );
  },
);

it('ignores a native zero count contradicted by returned attributes', async () => {
  const pages: number[] = [];
  const config = await listen(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { page } = JSON.parse(Buffer.concat(chunks).toString());
    pages.push(page);
    res.setHeader('X-Result-Count', '0');
    res.end(
      JSON.stringify({
        response: {
          Attribute:
            page === 1
              ? [
                  {
                    type: 'domain',
                    value: 'contradicted-count.example',
                    timestamp: '1793000000',
                    to_ids: '1',
                  },
                ]
              : [],
        },
      }),
    );
  });
  const rows: Indicator[] = [];
  expect(
    await ingestMisp(config, async batch => {
      rows.push(...batch);
    }),
  ).toEqual({
    pages: 2,
    examined: 1,
    inserted: 1,
    skipped: 0,
  });
  expect(rows.map(row => row.value)).toEqual(['contradicted-count.example']);
  expect(pages).toEqual([1, 2]);
});

it.each([
  'http-error',
  'redirect',
  'invalid-json',
  'echo-key',
  'writer-error',
  'timeout',
])(
  'sanitises %s without exposing the key or logging the response',
  async mode => {
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const config = await listen((_req, res) => {
      if (mode === 'timeout') return;
      if (mode === 'http-error' || mode === 'redirect')
        res.statusCode = mode === 'redirect' ? 302 : 403;
      res.end(
        mode === 'writer-error'
          ? JSON.stringify({
              response: {
                Attribute: [
                  {
                    type: 'ip-dst',
                    value: '8.8.8.8',
                    timestamp: '1793000000',
                    to_ids: true,
                  },
                ],
              },
            })
          : syntheticKey,
      );
    });
    if (mode === 'timeout') config.requestTimeoutMs = 20;
    let error: unknown;
    try {
      await ingestMisp(
        config,
        async () => {
          throw new Error(syntheticKey);
        },
        { retryDelaysMs: [0, 0] },
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(syntheticKey);
    expect((error as Error).cause).toBeUndefined();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  },
);

describe('diagnosable failures', () => {
  const attribute = {
    type: 'ip-dst',
    value: '8.8.8.8',
    timestamp: '1793000000',
    to_ids: '1',
  };
  const page = (attributes: unknown[]) =>
    JSON.stringify({ response: { Attribute: attributes } });

  async function failureOf(
    run: () => Promise<unknown>,
  ): Promise<MispIngestError> {
    try {
      await run();
    } catch (error) {
      expect(error).toBeInstanceOf(MispIngestError);
      const serialized = JSON.stringify(serializeError(error));
      expect(serialized).not.toContain(syntheticKey);
      expect((error as Error).cause).toBeUndefined();
      return error as MispIngestError;
    }
    throw new Error('expected ingestion to fail');
  }

  it.each([
    [401, 'check the MISP API key'],
    [302, 'redirects are refused'],
    [404, 'MISP refused the request'],
  ])('labels HTTP %i without retrying it', async (status, hint) => {
    let requests = 0;
    const config = await listen((_req, res) => {
      requests++;
      res.statusCode = status;
      res.end(syntheticKey);
    });
    const error = await failureOf(() =>
      ingestMisp(config, async () => {}, { retryDelaysMs: [0, 0] }),
    );
    expect(error).toMatchObject({
      stage: 'http',
      status,
      page: 1,
      attempts: 1,
      pagesFetched: 0,
      rowsWritten: 0,
    });
    expect(error.message).toContain(`HTTP ${status}`);
    expect(error.message).toContain(hint);
    expect(requests).toBe(1);
  });

  it('retries a transient 503 on the same page and completes the run', async () => {
    const pages: number[] = [];
    const config = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      pages.push(body.page);
      if (pages.length === 1) {
        res.statusCode = 503;
        res.end();
        return;
      }
      res.setHeader('X-Result-Count', body.page === 1 ? '1' : '0');
      res.end(page(body.page === 1 ? [attribute] : []));
    });
    const rows: Indicator[] = [];
    expect(
      await ingestMisp(
        config,
        async batch => {
          rows.push(...batch);
        },
        { retryDelaysMs: [0, 0] },
      ),
    ).toEqual({ pages: 2, examined: 1, inserted: 1, skipped: 0 });
    expect(pages).toEqual([1, 1, 2]);
    expect(rows.map(row => row.value)).toEqual(['8.8.8.8']);
  });

  it('gives up after the retry budget and reports attempts and progress', async () => {
    const pages: number[] = [];
    const config = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      pages.push(body.page);
      if (body.page === 2) {
        res.statusCode = 502;
        res.end(syntheticKey);
        return;
      }
      res.setHeader('X-Result-Count', '2');
      res.end(page([attribute, { ...attribute, value: '1.1.1.1' }]));
    });
    const error = await failureOf(() =>
      ingestMisp(config, async () => {}, { retryDelaysMs: [0, 0] }),
    );
    expect(error).toMatchObject({
      stage: 'http',
      status: 502,
      page: 2,
      attempts: 3,
      pagesFetched: 1,
      rowsWritten: 2,
    });
    expect(pages).toEqual([1, 2, 2, 2]);
  });

  it('labels a timeout and retries it', async () => {
    let requests = 0;
    const config = await listen(() => {
      requests++;
    });
    config.requestTimeoutMs = 20;
    const error = await failureOf(() =>
      ingestMisp(config, async () => {}, { retryDelaysMs: [0] }),
    );
    expect(error).toMatchObject({ stage: 'timeout', page: 1, attempts: 2 });
    expect(requests).toBe(2);
  });

  it('labels an oversized page with the page size hint', async () => {
    const config = await listen((_req, res) => {
      res.write(syntheticKey);
      res.end(Buffer.alloc(16 * 1024 * 1024 + 1, 32));
    });
    const error = await failureOf(() => ingestMisp(config, async () => {}));
    expect(error).toMatchObject({ stage: 'size', page: 1, attempts: 1 });
    expect(error.message).toContain('THREAT_INTEL_PAGE_SIZE');
  });

  it('labels an unparseable body without retrying it', async () => {
    let requests = 0;
    const config = await listen((_req, res) => {
      requests++;
      res.end(`{"echo":"${syntheticKey}"`);
    });
    const error = await failureOf(() =>
      ingestMisp(config, async () => {}, { retryDelaysMs: [0, 0] }),
    );
    expect(error).toMatchObject({ stage: 'parse', page: 1 });
    expect(requests).toBe(1);
  });

  it('separates a ClickHouse write failure from MISP faults', async () => {
    const config = await listen((_req, res) => {
      res.setHeader('X-Result-Count', '1');
      res.end(page([attribute]));
    });
    const writeError = Object.assign(new Error(syntheticKey), {
      code: '241',
      type: 'MEMORY_LIMIT_EXCEEDED',
    });
    const error = await failureOf(() =>
      ingestMisp(config, async () => {
        throw writeError;
      }),
    );
    expect(error).toMatchObject({
      stage: 'write',
      code: '241',
      page: 1,
      pagesFetched: 1,
      rowsWritten: 0,
    });
  });

  it('labels a refused connection with its system code', async () => {
    const config = await listen((_req, res) => res.end());
    await new Promise<void>(resolve => server.close(() => resolve()));
    const error = await failureOf(() =>
      ingestMisp(config, async () => {}, { retryDelaysMs: [0] }),
    );
    expect(error).toMatchObject({
      stage: 'network',
      code: 'ECONNREFUSED',
      attempts: 2,
    });
  });

  it('labels a TLS handshake failure without retrying it', async () => {
    let connections = 0;
    const config = await listen((_req, res) => res.end());
    server.on('connection', () => connections++);
    config.url = config.url.replace('http:', 'https:');
    const error = await failureOf(() =>
      ingestMisp(config, async () => {}, { retryDelaysMs: [0, 0] }),
    );
    expect(error.stage).toBe('tls');
    expect(error.code).toMatch(/SSL|TLS|EPROTO/);
    expect(connections).toBe(1);
  });

  it('labels an unreadable CA file as configuration', async () => {
    const config = await listen((_req, res) => res.end());
    config.url = config.url.replace('http:', 'https:');
    config.caFile = `/nonexistent/${syntheticKey}.pem`;
    const error = await failureOf(() => ingestMisp(config, async () => {}));
    expect(error).toMatchObject({ stage: 'config', code: 'ENOENT' });
  });
});
