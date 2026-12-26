import http from 'node:http';
import type { AddressInfo } from 'node:net';

import express, { type RequestHandler } from 'express';
import request from 'supertest';

import { getTeam } from '@/controllers/team';
import { ReadOnlyClickhouseClient } from '@/governance/readOnlyClickhouseClient';
import { queryPlace } from '@/middleware/queryPlace';
import { CallerClickhouseClient } from '@/utils/callerClickhouseClient';
import { continueAsCaller } from '@/utils/queryCaller';

jest.mock('@/controllers/team', () => ({ getTeam: jest.fn() }));
jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  QUERY_PLACES_PER_PERSON: 2,
  QUERY_PLACES: 3,
  QUERY_WAIT_SECONDS: 0.4,
}));

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Stands in for ClickHouse: takes `takes` ms and remembers what it was asked. */
let takes = 20;
let running = 0;
let most = 0;
let left = 0;
let asked: URLSearchParams[] = [];
const clickhouse = http.createServer((req, res) => {
  asked.push(new URL(req.url ?? '', 'http://clickhouse.test').searchParams);
  most = Math.max(most, ++running);
  const timer = setTimeout(() => res.end('{"data":[{"n":1}]}'), takes);
  res.once('close', () => {
    running--;
    clearTimeout(timer);
    if (!res.writableFinished) left++;
  });
});

let host = '';
let api: http.Server;
const signIn: RequestHandler = (req, _res, next) => {
  req.user = {
    _id: req.headers['x-person'] ?? 'a',
    team: 'team',
  } as never;
  next();
};

beforeAll(async () => {
  await new Promise<void>(resolve =>
    clickhouse.listen(0, '127.0.0.1', resolve),
  );
  host = `http://127.0.0.1:${(clickhouse.address() as AddressInfo).port}`;
  const app = express();
  app.use(signIn, continueAsCaller);
  // As MCP and the external API: one request can send several queries.
  app.get('/api', async (req, res) => {
    const client = new ReadOnlyClickhouseClient({
      host,
      managed: Boolean(req.query.managed),
    });
    try {
      const answers = await Promise.all(
        Array.from({ length: Number(req.query.n ?? 1) }, async () => {
          const result = await client.query({
            query: 'SELECT 1 AS n',
            clickhouse_settings: req.query.seconds
              ? { max_execution_time: Number(req.query.seconds) }
              : {},
          });
          return result.json();
        }),
      );
      res.json({ answers: answers.length });
    } catch (error) {
      if (!res.destroyed)
        res.status(503).json({ message: (error as Error).message });
    }
  });
  // As the proxy of the web page.
  app.get(
    '/page',
    (req, _res, next) => {
      req._hdx_connection = {
        host,
        id: 'c',
        name: 'c',
        username: 'u',
        password: '',
      };
      next();
    },
    queryPlace,
    async (req, _res, next) => {
      // As the SPL route, which reads the metadata again once it has its place.
      if (req.query.metadata)
        await (
          await new ReadOnlyClickhouseClient({ host }).query({
            query: 'SELECT 1',
          })
        ).json();
      next();
    },
    (_req, res) => {
      most = Math.max(most, ++running);
      setTimeout(() => {
        running--;
        res.json({});
      }, takes);
    },
  );
  api = await new Promise<http.Server>(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
});
afterAll(async () => {
  api.closeAllConnections();
  clickhouse.closeAllConnections();
  await Promise.all([
    new Promise(resolve => api.close(resolve)),
    new Promise(resolve => clickhouse.close(resolve)),
  ]);
});
beforeEach(() => {
  jest.mocked(getTeam).mockResolvedValue({} as never);
  takes = 20;
  most = left = 0;
  asked = [];
});

const get = (path: string, person = 'a') =>
  request(api).get(path).set('x-person', person);

it('counts the queries of one person together, from the page and from the API', async () => {
  const answers = await Promise.all([
    get('/api?n=5'),
    get('/page'),
    get('/page'),
    get('/page'),
  ]);
  expect(answers.map(answer => answer.status)).toEqual([200, 200, 200, 200]);
  expect(most).toBe(2);
  expect(running).toBe(0);
});

it('keeps all people together within the places', async () => {
  const answers = await Promise.all([
    get('/api?n=3', 'a'),
    get('/api?n=3', 'b'),
    get('/api?n=3', 'c'),
  ]);
  expect(answers.map(answer => answer.status)).toEqual([200, 200, 200]);
  expect(most).toBe(3);
});

it('answers that the server is busy when no place gets free in time', async () => {
  takes = 700;
  const slow = [get('/page').then(r => r), get('/page').then(r => r)];
  await sleep(50);
  const [page, viaApi] = await Promise.all([get('/page'), get('/api')]);
  expect(page.status).toBe(503);
  expect(page.headers['retry-after']).toBe('1');
  expect(page.body.message).toContain('The server is busy.');
  expect(viaApi.body.message).toContain('The server is busy.');
  await Promise.all(slow);
});

it('does not let requests with a place wait for each other', async () => {
  const answers = await Promise.all(
    Array.from({ length: 5 }, () => get('/page?metadata=1')),
  );
  expect(answers.map(answer => answer.status)).toEqual(Array(5).fill(200));
  expect(most).toBe(2);
});

it('stops the query and frees its place when the caller leaves', async () => {
  takes = 5_000;
  const callers = [1, 2].map(() => {
    const req = http.get(
      `http://127.0.0.1:${(api.address() as AddressInfo).port}/api`,
      {
        headers: { 'x-person': 'a' },
      },
    );
    req.on('error', () => undefined);
    return req;
  });
  while (running < 2) await sleep(5);
  callers.forEach(caller => caller.destroy());
  while (running > 0) await sleep(5);
  expect(left).toBe(2);
  takes = 20;
  expect((await get('/api')).status).toBe(200);
});

it('sends the limits with a query of a person', async () => {
  await get('/api');
  await get('/api?seconds=99999');
  await get('/api?managed=1');
  expect(asked.map(params => params.get('max_execution_time'))).toEqual([
    '300',
    '3600',
    null,
  ]);
  expect(asked[0]?.get('max_concurrent_queries_for_all_users')).toBe('80');
  expect(asked[0]?.get('cancel_http_readonly_queries_on_client_close')).toBe(
    '1',
  );
});

it('does not limit the queries of our own workers', async () => {
  const client = new CallerClickhouseClient({ host });
  await Promise.all(
    Array.from({ length: 6 }, async () =>
      (await client.query({ query: 'SELECT 1' })).json(),
    ),
  );
  expect(most).toBe(6);
  expect(asked.some(p => p.has('max_concurrent_queries_for_all_users'))).toBe(
    false,
  );
});
