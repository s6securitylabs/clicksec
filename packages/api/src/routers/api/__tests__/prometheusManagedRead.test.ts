import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import { getConnectionById } from '@/controllers/connection';
import router from '@/routers/api/prometheus';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';

const query = jest.fn(async () => ({ json: async () => ({ data: [] }) }));
const fetchMock = jest.fn();
const originalFetch = global.fetch;

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: jest.fn().mockImplementation(() => ({ query })),
}));
jest.mock('@/controllers/connection', () => ({ getConnectionById: jest.fn() }));
jest.mock('@/middleware/auth', () => ({
  getNonNullUserWithTeam: () => ({
    teamId: { toString: () => '507f1f77bcf86cd799439010' },
  }),
}));
jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(),
  ManagedReadBindingError: class ManagedReadBindingError extends Error {},
}));

const boundId = '507f1f77bcf86cd799439011';
const foreignId = '507f1f77bcf86cd799439012';
const binding = {
  teamId: '507f1f77bcf86cd799439010',
  connectionId: boundId,
  database: 'clicksec_owner',
  host: 'http://127.0.0.1:8123',
  username: 'reader_owner',
  password: 'server-secret',
};
const stored = {
  _id: new mongoose.Types.ObjectId(boundId),
  id: boundId,
  team: binding.teamId,
  name: 'Client editable',
};
const connection = {
  ...stored,
  host: 'http://127.0.0.1:1',
  username: 'default',
  password: 'client-secret',
  isPrometheusEndpoint: true,
};
const app = express();
app.use('/v1/prometheus', router);

const cases = [
  { path: '/query', params: { query: 'up', time: '1700000000' } },
  {
    path: '/query_range',
    params: { query: 'up', start: '1700000000', end: '1700000060', step: '60' },
  },
  { path: '/label/__name__/values', params: {} },
  {
    path: '/query_exemplars',
    params: { query: 'up', start: '1700000000', end: '1700000060' },
  },
];

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock;
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  jest.mocked(getConnectionById).mockResolvedValue(connection);
});

afterAll(() => {
  global.fetch = originalFetch;
});

it.each(cases)(
  'rejects an unbound ID on $path before loading credentials',
  async ({ path, params }) => {
    const response = await request(app)
      .get(pathFor(path))
      .query({
        ...params,
        connectionId: foreignId,
        database: 'foreign',
        table: 'otel_metrics_gauge',
      });
    expect(response.status).toBe(403);
    expect(getConnectionById).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it('fails closed when the bound Connection no longer belongs to the team', async () => {
  jest.mocked(getConnectionById).mockResolvedValueOnce(null);
  const response = await request(app).get(pathFor('/query_exemplars')).query({
    connectionId: boundId,
    query: 'up',
    start: '1700000000',
    end: '1700000060',
  });
  expect(response.status).toBe(404);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('retains the external Prometheus backend when managed mode is fully unset', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValueOnce(undefined);
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ status: 'success', data: [] }), {
      headers: { 'content-type': 'application/json' },
    }),
  );
  const response = await request(app).get(pathFor('/query_exemplars')).query({
    connectionId: boundId,
    query: 'up',
    start: '1700000000',
    end: '1700000060',
  });
  expect(response.status).toBe(200);
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('http://127.0.0.1:1/api/v1/query_exemplars'),
    expect.anything(),
  );
});

it.each(cases.filter(({ path }) => path !== '/query_exemplars'))(
  'retains client Connection credentials and database in fully unset mode on $path',
  async ({ path, params }) => {
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValueOnce(undefined);
    jest.mocked(getConnectionById).mockResolvedValueOnce({
      ...stored,
      host: 'http://127.0.0.1:8123',
      username: 'legacy_reader',
      password: 'legacy-secret',
      isPrometheusEndpoint: false,
    });
    const response = await request(app)
      .get(pathFor(path))
      .query({
        ...params,
        connectionId: boundId,
        database: 'client_database',
        table: 'prom_ts',
      });
    expect(response.status).toBe(200);
    expect(getConnectionById).toHaveBeenCalledWith(
      binding.teamId,
      boundId,
      true,
    );
    const { ClickhouseClient } = jest.requireMock(
      '@hyperdx/common-utils/dist/clickhouse/node',
    );
    expect(ClickhouseClient).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'http://127.0.0.1:8123',
        username: 'legacy_reader',
        password: 'legacy-secret',
      }),
    );
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        query_params: expect.objectContaining({ db: 'client_database' }),
      }),
    );
  },
);

it.each(cases.filter(({ path }) => path !== '/label/__name__/values'))(
  'rejects a POST body that overrides the bound query ID on $path',
  async ({ path, params }) => {
    const response = await request(app)
      .post(pathFor(path))
      .query({ connectionId: boundId })
      .type('form')
      .send({ ...params, connectionId: foreignId, table: 'prom_ts' });
    expect(response.status).toBe(403);
    expect(getConnectionById).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each(cases.filter(({ path }) => path !== '/label/__name__/values'))(
  'uses the managed reader when the POST body overrides a foreign query ID on $path',
  async ({ path, params }) => {
    const response = await request(app)
      .post(pathFor(path))
      .query({ connectionId: foreignId, database: 'foreign' })
      .type('form')
      .send({
        ...params,
        connectionId: boundId,
        database: 'foreign',
        table: 'prom_ts',
      });
    expect(response.status).toBe(200);
    expect(getConnectionById).toHaveBeenCalledWith(
      binding.teamId,
      boundId,
      false,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    if (path !== '/query_exemplars') {
      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({
          query_params: expect.objectContaining({ db: binding.database }),
        }),
      );
    }
  },
);

it.each(cases)(
  'fails closed when the private binding is unavailable on $path',
  async ({ path, params }) => {
    jest
      .mocked(getClicksecManagedReadBinding)
      .mockRejectedValue(new ManagedReadBindingError());
    const response = await request(app)
      .get(pathFor(path))
      .query({
        ...params,
        connectionId: boundId,
        table: 'otel_metrics_gauge',
      });
    expect(response.status).toBe(503);
    expect(getConnectionById).not.toHaveBeenCalled();
  },
);

it.each(cases)(
  'ignores editable host, credentials and backend flag on $path',
  async ({ path, params }) => {
    const response = await request(app)
      .get(pathFor(path))
      .query({
        ...params,
        connectionId: boundId,
        database: 'foreign',
        table: 'otel_metrics_gauge',
      });
    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getConnectionById).toHaveBeenCalledWith(
      binding.teamId,
      boundId,
      false,
    );
    if (path !== '/query_exemplars') {
      const { ClickhouseClient } = jest.requireMock(
        '@hyperdx/common-utils/dist/clickhouse/node',
      );
      expect(ClickhouseClient).toHaveBeenCalledWith(
        expect.objectContaining({
          host: binding.host,
          username: binding.username,
          password: binding.password,
        }),
      );
      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({
          query_params: expect.objectContaining({ db: binding.database }),
        }),
      );
    }
  },
);

function pathFor(path: string) {
  return `/v1/prometheus${path}`;
}
