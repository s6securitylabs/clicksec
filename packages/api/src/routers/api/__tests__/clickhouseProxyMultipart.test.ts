import express, { Request, Response } from 'express';
import request from 'supertest';
import { gzipSync } from 'zlib';

import { getConnectionById } from '@/controllers/connection';
import { beginAudit, completeAudit } from '@/governance/audit';
import router from '@/routers/api/clickhouseProxy';

jest.mock('@/middleware/auth', () => ({
  getNonNullUserWithTeam: jest.fn(() => ({
    teamId: { toString: () => 'fixture-team' },
    userId: { toString: () => 'fixture-user' },
  })),
}));
jest.mock('@/controllers/team', () => ({
  getTeam: jest.fn(async () => ({})),
}));
jest.mock('@/controllers/connection', () => ({
  getConnectionById: jest.fn(async () => ({
    host: 'http://127.0.0.1:8123',
    id: '507f1f77bcf86cd799439011',
    username: 'reader',
    password: '',
  })),
}));
jest.mock('@/governance/audit', () => ({
  beginAudit: jest.fn(async () => 'fixture-audit'),
  completeAudit: jest.fn(async () => undefined),
}));
jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(async () => undefined),
  ManagedReadBindingError: class ManagedReadBindingError extends Error {},
}));
jest.mock('http-proxy-middleware', () => ({
  createProxyMiddleware: jest.fn(
    (options: { pathRewrite: (path: string, req: Request) => string }) =>
      (req: Request, res: Response) =>
        res.json({
          path: options.pathRewrite(req.originalUrl, req),
          body: Buffer.isBuffer(req.body)
            ? req.body.toString('utf8')
            : req.body,
          contentType: req.headers['content-type'],
        }),
  ),
}));

function app() {
  const instance = express();
  // Match api-app.ts; Next's API route streams the original request unchanged.
  instance.use(express.json({ limit: '32mb' }));
  instance.use(express.text({ limit: '32mb' }));
  instance.use(express.urlencoded({ extended: false, limit: '32mb' }));
  instance.use('/clickhouse-proxy', router);
  return instance;
}

beforeEach(() => jest.clearAllMocks());

it('accepts the browser client multipart query and bound autocomplete parameter', async () => {
  const response = await request(app())
    .post('/clickhouse-proxy/?default_format=JSON')
    .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
    .field('query', 'SELECT {term:String} AS autocomplete FORMAT JSON')
    .field('param_term', 'analyst query');

  expect(response.status).toBe(200);
  const fields = await new globalThis.Response(response.body.body, {
    headers: { 'content-type': response.body.contentType },
  }).formData();
  expect([...fields]).toEqual([
    ['query', 'SELECT {term:String} AS autocomplete FORMAT JSON'],
    ['param_term', 'analyst query'],
  ]);
  expect(response.body.path).toBe(
    '/?default_format=JSON&max_execution_time=300&cancel_http_readonly_queries_on_client_close=1&max_concurrent_queries_for_all_users=80&readonly=2',
  );
  expect(getConnectionById).toHaveBeenCalledTimes(1);
  expect(beginAudit).not.toHaveBeenCalled();
  expect(completeAudit).not.toHaveBeenCalled();
});

it.each([
  ['write', [['query', 'INSERT INTO logs VALUES (1)']]],
  ['multiple statements', [['query', 'SELECT 1; DROP TABLE logs']]],
  [
    'duplicate query',
    [
      ['query', 'SELECT 1'],
      ['query', 'SELECT 2'],
    ],
  ],
  [
    'duplicate value',
    [
      ['query', 'SELECT {x:String}'],
      ['param_x', 'a'],
      ['param_x', 'b'],
    ],
  ],
  [
    'identity',
    [
      ['query', 'SELECT 1'],
      ['user', 'default'],
    ],
  ],
  [
    'settings',
    [
      ['query', 'SELECT 1'],
      ['readonly', '0'],
    ],
  ],
  [
    'external table',
    [
      ['query', 'SELECT 1'],
      ['table_structure', 'x String'],
    ],
  ],
  ['missing query', [['param_x', 'value']]],
])(
  'refuses multipart %s with the SQL-bound response body before forwarding',
  async (_name, fields) => {
    let call = request(app())
      .post('/clickhouse-proxy/')
      .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011');
    for (const [name, value] of fields) call = call.field(name, value);
    const response = await call;
    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      message: 'Only a single read query is allowed',
    });
    expect(getConnectionById).not.toHaveBeenCalled();
    expect(completeAudit).toHaveBeenCalledWith(
      'fixture-team',
      'fixture-audit',
      403,
    );
  },
);

it.each(['query=SELECT%201', 'param_term=url-value'])(
  'refuses conflicting URL and multipart inputs: %s',
  async parameters => {
    const response = await request(app())
      .post(`/clickhouse-proxy/?${parameters}`)
      .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
      .field('query', 'SELECT {term:String}')
      .field('param_term', 'body-value');
    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      message: 'Only a single read query is allowed',
    });
    expect(getConnectionById).not.toHaveBeenCalled();
  },
);

it.each(['decompress=1', 'dialect=prql'])(
  'refuses text that ClickHouse would read in another way: %s',
  async parameters => {
    const response = await request(app())
      .post(`/clickhouse-proxy/?${parameters}`)
      .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
      .set('Content-Type', 'text/plain')
      .send('SELECT 1');
    expect(response.status).toBe(403);
    expect(getConnectionById).not.toHaveBeenCalled();
  },
);

it('refuses a compressed body', async () => {
  const call = request(app())
    .post('/clickhouse-proxy/')
    .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
    .set('Content-Type', 'text/plain')
    .set('Content-Encoding', 'gzip');
  call.write(gzipSync('SELECT 1'));
  expect((await call).status).toBe(403);
  expect(getConnectionById).not.toHaveBeenCalled();
});

it('says when a query reads outside the tables of ClickSec', async () => {
  const response = await request(app())
    .post('/clickhouse-proxy/')
    .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
    .set('Content-Type', 'text/plain')
    .send("SELECT * FROM url('http://example.test')");
  expect(response.status).toBe(403);
  expect(response.body.message).toContain('outside the tables of ClickSec');
  expect(getConnectionById).not.toHaveBeenCalled();
});

describe.each([
  'additional_result_filter',
  'additional_table_filters',
  'filter',
  'select',
  'order',
])('the setting %s', name => {
  const post = (parameters = '') =>
    request(app())
      .post(`/clickhouse-proxy/${parameters}`)
      .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011');

  it.each([
    ['', `SELECT 1 SETTINGS ${name} = 'x'`],
    [`?query=SELECT%201%20SETTINGS%20${name}='x'`, ''],
    [`?${name}=x`, 'SELECT 1'],
    [`?max_threads=1&${name}=x&${name}=y`, 'SELECT 1'],
    [`?${name.toUpperCase()}=x`, 'SELECT 1'],
    [`?%${name.charCodeAt(0).toString(16)}${name.slice(1)}=x`, 'SELECT 1'],
  ])('is refused in the address or the text: %s %s', async (address, sql) => {
    const response = await post(address)
      .set('Content-Type', 'text/plain')
      .send(sql);
    expect(response.status).toBe(403);
    expect(response.body.message).toContain('outside the tables of ClickSec');
    expect(getConnectionById).not.toHaveBeenCalled();
  });

  it('is refused in a form', async () => {
    const forms = [
      post().field('query', `SELECT 1 SETTINGS ${name} = 'x'`),
      post().field('query', 'SELECT 1').field(name, 'x'),
      post(`?${name}=x`).field('query', 'SELECT 1'),
      post()
        .type('form')
        .send({ query: 'SELECT 1', [name]: 'x' }),
      post()
        .type('form')
        .send({ query: `SELECT 1 SETTINGS ${name} = 'x'` }),
    ];
    for (const form of forms) expect((await form).status).toBe(403);
    expect(getConnectionById).not.toHaveBeenCalled();
  });

  it('is admitted as a column or a searched text', async () => {
    const sql = `SELECT Body FROM logs WHERE Body LIKE '%${name} = 1%'`;
    const column = 'SELECT filter, `select`, `order` FROM logs ORDER BY filter';
    for (const query of [
      post('?param_a=1&max_threads=1')
        .set('Content-Type', 'text/plain')
        .send(sql),
      post().field('query', 'SELECT {a:String}').field('param_a', name),
      post().set('Content-Type', 'text/plain').send(column),
      post().field('query', column),
    ])
      expect((await query).status).toBe(200);
  });
});

it('refuses forms without a length, or compressed, before reading them', async () => {
  const post = () =>
    request(app())
      .post('/clickhouse-proxy/')
      .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011');
  const withoutLength = post().set(
    'Content-Type',
    'multipart/form-data; boundary=b',
  );
  withoutLength.write('--b--'); // Written piece by piece, so sent chunked.
  for (const response of [
    await withoutLength,
    await post().set('Content-Encoding', 'gzip').field('query', 'SELECT 1'),
  ]) {
    expect(response.status).toBe(411);
    expect(response.body).toEqual({
      message: 'Forms must state their length and not be compressed.',
    });
  }
  expect(getConnectionById).not.toHaveBeenCalled();
});

it('refuses file parts and malformed boundaries', async () => {
  for (const response of [
    await request(app())
      .post('/clickhouse-proxy/')
      .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
      .field('query', 'SELECT 1')
      .attach('param_x', Buffer.from('value'), 'value.txt'),
    await request(app())
      .post('/clickhouse-proxy/')
      .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
      .set('Content-Type', 'multipart/form-data; boundary=missing')
      .send('SELECT 1'),
  ]) {
    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      message: 'Only a single read query is allowed',
    });
  }
  expect(getConnectionById).not.toHaveBeenCalled();
});
