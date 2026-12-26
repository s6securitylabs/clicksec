import express, { Request, Response } from 'express';
import request from 'supertest';

import { getConnectionById } from '@/controllers/connection';
import router from '@/routers/api/clickhouseProxy';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';

jest.mock('@/middleware/auth', () => ({
  getNonNullUserWithTeam: jest.fn(() => ({
    teamId: { toString: () => 'fixture-team' },
  })),
}));

jest.mock('@/controllers/team', () => ({
  getTeam: jest.fn(async () => ({})),
}));
jest.mock('@/controllers/connection', () => ({
  getConnectionById: jest.fn(async () => ({
    host: 'http://127.0.0.1:8123',
    id: '507f1f77bcf86cd799439011',
    name: 'blank-password fixture',
    username: 'restricted',
    password: '',
  })),
}));

jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(async () => undefined),
  ManagedReadBindingError: class ManagedReadBindingError extends Error {},
}));

// Exercise the actual router middleware and rewrite callback. The repository's
// default proxy mock never forwards or responds, so this local mock records
// exactly what the proxy would receive after the selected Connection is loaded.
jest.mock('http-proxy-middleware', () => ({
  createProxyMiddleware: jest.fn(
    (options: {
      pathRewrite: (path: string, req: Request) => string;
      on: {
        proxyRes: (
          response: {
            statusCode: number;
            headers: Record<string, string | string[] | undefined>;
          },
          req: Request,
          res: Response,
        ) => void;
      };
    }) =>
      (req: Request, res: Response) => {
        const targetResponse = {
          statusCode: 200,
          headers: {
            'set-cookie': ['connect.sid=fixture-target-cookie; Path=/'],
          },
        };
        options.on.proxyRes(targetResponse, req, res);
        const targetCookie = targetResponse.headers['set-cookie'];
        if (targetCookie) res.setHeader('set-cookie', targetCookie);
        res.json({
          headers: req.headers,
          path: options.pathRewrite(req.originalUrl, req),
          connection: req._hdx_connection,
        });
      },
  ),
}));

beforeEach(() => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(undefined);
});

it('withholds request and response cookies from the selected Connection', async () => {
  const app = express();
  app.use(express.text({ type: '*/*' }));
  app.use('/clickhouse-proxy', router);

  const response = await request(app)
    .post(
      '/clickhouse-proxy/?us%65r=default&USER=other&password=x&database=own',
    )
    .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
    .set('X-ClickHouse-User', 'default')
    .set('X-ClickHouse-Key', 'injected')
    .set('Authorization', 'Basic ZGVmYXVsdDo=')
    .set('Cookie', 'connect.sid=fixture-session')
    .send('SELECT 1');

  expect(response.status).toBe(200);
  expect(response.body.headers).not.toHaveProperty('authorization');
  expect(response.body.headers).not.toHaveProperty('x-clickhouse-user');
  expect(response.body.headers).not.toHaveProperty('x-clickhouse-key');
  expect(response.body.headers).not.toHaveProperty('cookie');
  expect(response.headers).not.toHaveProperty('set-cookie');
  expect(response.body.path).toBe(
    '/?database=own&max_execution_time=300&cancel_http_readonly_queries_on_client_close=1&max_concurrent_queries_for_all_users=80&readonly=2',
  );
});

it('uses only the server-owned reader and database for its bound Connection', async () => {
  jest.mocked(getConnectionById).mockClear();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue({
    teamId: '507f1f77bcf86cd799439010',
    connectionId: '507f1f77bcf86cd799439011',
    database: 'clicksec_a',
    host: 'http://127.0.0.1:8124',
    username: 'managed_reader_a',
    password: 'managed_secret_a',
  });
  const app = express();
  app.use(express.text({ type: '*/*' }));
  app.use('/clickhouse-proxy', router);

  const own = await request(app)
    .post(
      '/clickhouse-proxy/?DATABASE=foreign&DeFaUlT_DaTaBaSe=foreign&max_execution_time=60&MAX_EXECUTION_TIME=0&max_memory_usage=0&max_threads=0&max_result_rows=0',
    )
    .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
    .set('X-ClickHouse-Database', 'foreign')
    .set('X-ClickHouse-Default-Database', 'foreign')
    .send('SELECT 1');
  expect(own.status).toBe(200);
  expect(own.body.connection).toMatchObject({
    host: 'http://127.0.0.1:8124',
    username: 'managed_reader_a',
    password: 'managed_secret_a',
  });
  const forwarded = new URL(own.body.path, 'http://localhost').searchParams;
  expect(forwarded.get('database')).toBe('clicksec_a');
  expect(forwarded.getAll('max_execution_time')).toEqual(['30']);
  expect(forwarded.has('MAX_EXECUTION_TIME')).toBe(false);
  expect(forwarded.get('max_memory_usage')).toBe('1073741824');
  expect(forwarded.get('max_threads')).toBe('2');
  expect(forwarded.get('max_result_rows')).toBe('100000');
  expect(forwarded.get('readonly')).toBe('2');
  expect(own.body.headers).not.toHaveProperty('x-clickhouse-database');
  expect(own.body.headers).not.toHaveProperty('x-clickhouse-default-database');

  const shared = await request(app)
    .post('/clickhouse-proxy/')
    .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439012')
    .send('SELECT 1');
  expect(shared.status).toBe(403);
  expect(getConnectionById).toHaveBeenCalledTimes(1);
});

it('refuses a missing managed binding before selecting any client Connection', async () => {
  jest.mocked(getConnectionById).mockClear();
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockImplementationOnce(async () => {
      throw new ManagedReadBindingError();
    });
  const app = express();
  app.use(express.text({ type: '*/*' }));
  app.use('/clickhouse-proxy', router);
  const response = await request(app)
    .post('/clickhouse-proxy/')
    .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
    .send('SELECT 1');
  expect(response.status).toBe(503);
  expect(getConnectionById).not.toHaveBeenCalled();
});

it('forces readonly mode and withholds caller override headers and settings', async () => {
  const app = express();
  app.use(express.text({ type: '*/*' }));
  app.use('/clickhouse-proxy', router);
  const response = await request(app)
    .post('/clickhouse-proxy/?readonly=0&READONLY=0&session_id=privileged')
    .set('x-hyperdx-connection-id', '507f1f77bcf86cd799439011')
    .set('X-ClickHouse-Settings', 'readonly=0')
    .send('SELECT 1');
  expect(response.status).toBe(200);
  expect(response.body.path).toBe(
    '/?max_execution_time=300&cancel_http_readonly_queries_on_client_close=1&max_concurrent_queries_for_all_users=80&readonly=2',
  );
  expect(response.body.headers).not.toHaveProperty('x-clickhouse-settings');
});
