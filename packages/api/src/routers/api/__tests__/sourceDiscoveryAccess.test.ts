import { parameterizedQueryToSql } from '@hyperdx/common-utils/dist/clickhouse';
import type { Metadata } from '@hyperdx/common-utils/dist/core/metadata';
import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import { renderChartConfig } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import { buildSearchChartConfig } from '@hyperdx/common-utils/dist/core/searchChartConfig';
import {
  SourceKind,
  SourceSchema,
  TLogSource,
} from '@hyperdx/common-utils/dist/types';
import { createHash } from 'crypto';
import express, { Request, Response } from 'express';
import { IncomingMessage, ServerResponse } from 'http';
import mongoose from 'mongoose';
import { Socket } from 'net';

import { validateAlertInput } from '@/controllers/alerts';
import { updateSavedSearch } from '@/controllers/savedSearch';
import {
  createSource,
  deleteSource,
  getSource,
  updateSource,
} from '@/controllers/sources';
import * as webhooks from '@/controllers/webhook';
import { assertReadOnlySql } from '@/governance/readOnlySql';
import { registerGetSavedSearch } from '@/mcp/tools/savedSearches/getSavedSearch';
import { registerSaveSavedSearch } from '@/mcp/tools/savedSearches/saveSavedSearch';
import type { ToolRegistrar } from '@/mcp/tools/types';
import { isUserAuthenticated } from '@/middleware/auth';
import { appErrorHandler } from '@/middleware/error';
import { AlertSource } from '@/models/alert';
import Alert from '@/models/alert';
import Connection from '@/models/connection';
import { SavedSearch } from '@/models/savedSearch';
import { LogSource, Source } from '@/models/source';
import User from '@/models/user';
import alerts from '@/routers/api/alerts';
import proxy from '@/routers/api/clickhouseProxy';
import detections from '@/routers/api/detections';
import savedSearches from '@/routers/api/savedSearch';
import sources from '@/routers/api/sources';
import externalSavedSearches from '@/routers/external-api/v2/savedSearches';
import { getClicksecManagedReadBinding } from '@/services/clicksecManagedReadBinding';
import * as queryLimits from '@/utils/managedProxyQueryLimits';
import * as queryPlaces from '@/utils/queryPlaces';

import myEvent from './fixtures/custom-field-mapping.json';

// Session identity, storage and upstream transport are fixtures. The native
// auth middleware, roles, team-scoped controllers and proxy query guards run.
// Keep the real error middleware; replace its logging sink so fake timers do
// not leave Pino transport workers alive in these socket-free unit tests.
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));
jest.mock('@/governance/audit', () => ({
  beginAudit: jest.fn(async () => 'fixture-audit'),
  completeAudit: jest.fn(async () => undefined),
}));
jest.mock('@/controllers/team', () => ({
  ...jest.requireActual('@/controllers/team'),
  // For the time limit of the team's queries.
  getTeam: async () => ({}),
}));
jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(async () => undefined),
  ManagedReadBindingError: class ManagedReadBindingError extends Error {},
}));
const mockNativeQuery = jest.fn();
const mockNativeClose = jest.fn(async () => undefined);
jest.mock('@clickhouse/client', () => ({
  ...jest.requireActual('@clickhouse/client'),
  createClient: () => ({ query: mockNativeQuery, close: mockNativeClose }),
}));
let mockProxyData: unknown;
const mockForward = jest.fn();
jest.mock('http-proxy-middleware', () => ({
  createProxyMiddleware: jest.fn(
    (options: { pathRewrite: (path: string, req: Request) => string }) =>
      (req: Request, res: Response) => {
        mockForward(req.body, options.pathRewrite(req.originalUrl, req));
        res.json({
          data: mockProxyData ?? [{ name: 'MySourcetype', type: 'String' }],
        });
      },
  ),
}));

const team = '64b000000000000000000001';
const foreignTeam = '64b000000000000000000002';
const connection = '64b000000000000000000003';
const sourceId = '64b000000000000000000004';
const source: TLogSource = {
  id: sourceId,
  name: 'My custom firewall',
  kind: SourceKind.Log,
  connection,
  from: { databaseName: 'my', tableName: 'custom_logs' },
  timestampValueExpression: 'EventTime',
  defaultTableSelectExpression: 'EventTime, RetainedOriginal',
  bodyExpression: 'NormalizedMessage',
};
const originalProfile = process.env.CLICKSEC_SUPPORTED_PROFILE;

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  mockProxyData = undefined;
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  delete process.env.CLICKSEC_SUPPORTED_PROFILE;
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(undefined);
});
afterEach(() => {
  if (originalProfile === undefined)
    delete process.env.CLICKSEC_SUPPORTED_PROFILE;
  else process.env.CLICKSEC_SUPPORTED_PROFILE = originalProfile;
});

// Invoke the real Express chain without a listening socket. This runs under
// the unit/offline policy; it creates no fixture service or network exception.
async function call(
  path: string,
  {
    method = 'GET',
    role = 'viewer',
    signedIn = true,
    body,
    selectedConnection = connection,
    actorTeam = team,
    actorUser = '64b000000000000000000005',
    sessionId = 'fixture-session',
    consumerRouter,
    consumerMount = '/consumer',
  }: {
    method?: string;
    role?: string;
    signedIn?: boolean;
    body?: unknown;
    selectedConnection?: string;
    actorTeam?: string;
    actorUser?: string;
    sessionId?: string;
    consumerRouter?: express.Router;
    consumerMount?: string;
  } = {},
): Promise<{ status: number; text: string }> {
  const app = express();
  app.use((req, _res, next) => {
    req.isAuthenticated = (() => signedIn) as Request['isAuthenticated'];
    if (signedIn)
      req.user = new User({ _id: actorUser, team: actorTeam, role });
    req.sessionID = sessionId;
    req.body = body;
    next();
  });
  if (consumerRouter)
    app.use(consumerMount, isUserAuthenticated, consumerRouter);
  app.use('/sources', isUserAuthenticated, sources);
  app.use('/saved-search', isUserAuthenticated, savedSearches);
  app.use('/clickhouse-proxy', isUserAuthenticated, proxy);
  app.use((_req, res) => res.status(404).json({ message: 'Not found' }));
  app.use(appErrorHandler);
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = path;
  req.headers = { 'x-hyperdx-connection-id': selectedConnection };
  const res = new ServerResponse(req);
  return new Promise((resolve, reject) => {
    res.end = ((chunk?: string | Buffer) => {
      res.emit('finish');
      res.emit('close');
      resolve({ status: res.statusCode, text: chunk?.toString() ?? '' });
      return res;
    }) as typeof res.end;
    app(req as Request, res as Response, reject);
  });
}

it('refuses signed-out source listing and field metadata before storage or forwarding', async () => {
  const find = jest.spyOn(Source, 'find');
  for (const path of ['/sources', '/clickhouse-proxy']) {
    expect((await call(path, { signedIn: false })).status).toBe(401);
  }
  expect(find).not.toHaveBeenCalled();
  expect(mockForward).not.toHaveBeenCalled();
});

it('lists the viewer’s custom sources with server-owned team scope and unchanged expressions', async () => {
  const doc = new LogSource({ ...source, _id: sourceId, team });
  const find = jest.spyOn(Source, 'find').mockResolvedValue([doc]);
  const result = await call(`/sources?team=${foreignTeam}`);
  expect(result.status).toBe(200);
  expect(find).toHaveBeenCalledWith({ team });
  expect(JSON.parse(result.text)).toEqual([expect.objectContaining(source)]);
});

it('does not resolve a foreign source and refuses viewer source mutations before storage', async () => {
  const findOne = jest.spyOn(Source, 'findOne').mockResolvedValue(null);
  expect(await getSource(team, sourceId)).toBeNull();
  expect(findOne).toHaveBeenCalledWith({ _id: sourceId, team });
  findOne.mockClear();
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const path = method === 'POST' ? '/sources' : `/sources/${sourceId}`;
    expect((await call(path, { method, body: source })).status).toBe(403);
  }
  expect(findOne).not.toHaveBeenCalled();
});

it('retains installation-owned source write refusals and does not write configuration', async () => {
  process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
  const create = jest.spyOn(LogSource, 'create');
  const find = jest.spyOn(Source, 'findOne');
  const remove = jest.spyOn(Source, 'findOneAndDelete');
  expect(() => createSource(team, source)).toThrow(
    'original installation bindings',
  );
  await expect(updateSource(team, sourceId, source)).rejects.toMatchObject({
    statusCode: 403,
  });
  expect(() => deleteSource(team, sourceId)).toThrow(
    'original installation bindings',
  );
  expect(create).not.toHaveBeenCalled();
  expect(find).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it('refuses foreign connections and an unbound managed connection before forwarding metadata', async () => {
  const find = jest.spyOn(Connection, 'findOne').mockReturnValue({
    select: () => ({ exec: async () => null }),
  } as unknown as ReturnType<typeof Connection.findOne>);
  const result = await call('/clickhouse-proxy', {
    method: 'POST',
    body: 'DESCRIBE my.custom_logs',
  });
  expect(result.status).toBe(404);
  expect(find).toHaveBeenCalledWith({ _id: connection, team });
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue({
    teamId: team,
    connectionId: connection,
    database: 'my',
    host: 'http://127.0.0.1:8123',
    username: 'fixture_reader',
    password: '',
  });
  find.mockClear();
  expect(
    (
      await call('/clickhouse-proxy', {
        method: 'POST',
        body: 'DESCRIBE my.custom_logs',
        selectedConnection: sourceId,
      })
    ).status,
  ).toBe(403);
  expect(find).not.toHaveBeenCalled();
  expect(mockForward).not.toHaveBeenCalled();
});

it('uses native DESCRIBE and read-only managed limits for viewer field discovery', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue({
    teamId: team,
    connectionId: connection,
    database: 'my',
    host: 'http://127.0.0.1:8123',
    username: 'fixture_reader',
    password: '',
  });
  jest.spyOn(Connection, 'findOne').mockReturnValue({
    select: () => ({
      exec: async () =>
        new Connection({
          _id: connection,
          team,
          name: 'My',
          host: 'http://127.0.0.1:8123',
        }),
    }),
  } as unknown as ReturnType<typeof Connection.findOne>);
  const metadata = getMetadata({
    query: async ({
      query,
      query_params,
      connectionId,
    }: {
      query: string;
      query_params: Record<string, string>;
      connectionId: string;
    }) => {
      const parameters = new URLSearchParams({
        readonly: '0',
        max_execution_time: '0',
        max_result_rows: '0',
      });
      for (const [key, value] of Object.entries(query_params))
        parameters.set(`param_${key}`, value);
      const response = await call(`/clickhouse-proxy?${parameters}`, {
        method: 'POST',
        body: query,
        selectedConnection: connectionId,
      });
      expect(response).toMatchObject({ status: 200 });
      return { json: async () => JSON.parse(response.text) };
    },
  } as unknown as Parameters<typeof getMetadata>[0]);
  expect(
    await metadata.getColumns({
      databaseName: 'my',
      tableName: 'custom_logs',
      connectionId: connection,
    }),
  ).toEqual([{ name: 'MySourcetype', type: 'String' }]);
  const [sql, path] = mockForward.mock.calls[0];
  expect(sql).toMatch(/^DESCRIBE \{\w+:Identifier\}\.\{\w+:Identifier\}$/);
  const params = new URL(path, 'http://localhost').searchParams;
  const identifiers = [...sql.matchAll(/\{(\w+):Identifier\}/g)].map(match =>
    params.get(`param_${match[1]}`),
  );
  expect(identifiers).toEqual(['my', 'custom_logs']);
  expect(params.get('readonly')).toBe('2');
  expect(params.get('max_execution_time')).toBe('30');
  expect(params.get('max_result_rows')).toBe('100000');
  expect(params.get('database')).toBe('my');
});

it.each([
  'INSERT INTO my.custom_logs VALUES (1)',
  'DESCRIBE my.custom_logs; SELECT 1',
])(
  'refuses non-read or multiple statements through the metadata proxy: %s',
  async body => {
    expect(
      (await call('/clickhouse-proxy', { method: 'POST', body })).status,
    ).toBe(403);
    expect(mockForward).not.toHaveBeenCalled();
  },
);

const mappings = {
  version: 1,
  index: 'my_firewall',
  source: 'MyOrigin',
  sourcetype: 'MyFormat',
  _time: 'EventTime',
  _raw: {
    column: 'RetainedOriginal',
    retention: 'verbatim',
    evidence: 'Synthetic custom fixture retains the original UTF-8 input.',
  },
};

it('saves explicit mappings through the operator API without replacing custom source configuration', async () => {
  const doc = new LogSource({ ...source, _id: sourceId, team });
  jest.spyOn(Source, 'findOne').mockResolvedValue(doc);
  jest
    .spyOn(Connection, 'exists')
    .mockResolvedValue({ _id: new mongoose.Types.ObjectId(connection) });
  const update = jest.spyOn(LogSource, 'findOneAndUpdate').mockImplementation(((
    _filter: unknown,
    change: unknown,
  ) => {
    const set = (change as { $set: Record<string, unknown> }).$set;
    const saved = new LogSource({ ...(doc.toObject() as object), ...set });
    return saved.validate().then(() => saved);
  }) as unknown as typeof LogSource.findOneAndUpdate);
  const result = await call(`/sources/${sourceId}/field-mappings`, {
    method: 'PUT',
    role: 'operator',
    body: { expectedRevision: 0, mappings },
  });
  expect(result.status).toBe(200);
  expect(JSON.parse(result.text)).toMatchObject({
    mappings,
    revision: 1,
    boundTo: {
      connection,
      databaseName: 'my',
      tableName: 'custom_logs',
      timestampValueExpression: 'EventTime',
    },
  });
  expect(Object.keys(update.mock.calls[0][1]!)).toEqual(['$set', '$inc']);
  expect((update.mock.calls[0][1] as any).$inc).toEqual({ __v: 1 });
  expect(Object.keys((update.mock.calls[0][1] as any).$set)).toEqual([
    'fieldMappings',
  ]);
  expect(JSON.parse(JSON.stringify(doc))).toMatchObject(source);
});

const columns = [
  { name: 'MyOrigin', type: 'String' },
  { name: 'MyFormat', type: 'LowCardinality(String)' },
  { name: 'EventTime', type: "DateTime64(9, 'UTC')" },
  { name: 'IngestTime', type: 'DateTime' },
  { name: 'RetainedOriginal', type: 'String' },
  { name: 'NormalizedMessage', type: 'String' },
];

function mappingFixture() {
  // BSON-shaped persistence fixture: real Mongoose casting/validation and
  // fresh hydration on read, but no Mongo process or durable storage claim.
  let stored = new LogSource({ ...source, _id: sourceId, team }).toObject();
  jest
    .spyOn(Source, 'find')
    .mockImplementation((async () => [
      LogSource.hydrate(stored),
    ]) as unknown as typeof Source.find);
  const find = jest
    .spyOn(Source, 'findOne')
    .mockImplementation((async (filter: { team: string; _id: string }) =>
      filter.team === team && filter._id === sourceId
        ? LogSource.hydrate(stored)
        : null) as unknown as typeof Source.findOne);
  jest
    .spyOn(Connection, 'exists')
    .mockResolvedValue({ _id: new mongoose.Types.ObjectId(connection) });
  jest.spyOn(Connection, 'findOne').mockReturnValue({
    select: () => ({
      exec: async () =>
        new Connection({
          _id: connection,
          team,
          name: 'Synthetic one',
          host: 'http://example.test:8123',
        }),
    }),
  } as unknown as ReturnType<typeof Connection.findOne>);
  const write = jest
    .spyOn(LogSource, 'findOneAndUpdate')
    .mockImplementation((async (
      _filter: unknown,
      update: { $set: object; $inc: { __v: number } },
    ) => {
      const doc = new LogSource({ ...(stored as object), ...update.$set });
      doc.set('__v', (doc.get('__v') ?? 0) + update.$inc.__v);
      await doc.validate();
      stored = doc.toObject();
      return doc;
    }) as unknown as typeof LogSource.findOneAndUpdate);
  mockNativeQuery.mockImplementation(async () => ({
    json: async () => ({ data: columns }),
  }));
  return { find, write, read: () => stored };
}

it('reloads and resolves the saved custom dataset using current native table metadata for a viewer', async () => {
  const fixture = mappingFixture();
  const before = JSON.stringify(fixture.read());
  const save = await call(`/sources/${sourceId}/field-mappings`, {
    method: 'PUT',
    role: 'operator',
    body: { expectedRevision: 0, mappings },
  });
  expect(save.status).toBe(200);
  const saved = JSON.parse(save.text);
  const listing = await call('/sources');
  expect(listing.status).toBe(200);
  expect(SourceSchema.parse(JSON.parse(listing.text)[0])).toMatchObject({
    ...source,
    fieldMappings: saved,
  });
  const resolved = await call(
    `/sources/${sourceId}/field-mappings?index=my_firewall`,
  );
  expect(resolved.status).toBe(200);
  expect(JSON.parse(resolved.text)).toEqual({
    status: 'resolved',
    sourceId,
    ...saved,
    fields: {
      index: { kind: 'literal', value: 'my_firewall', scope: 'source-table' },
      source: { kind: 'column', column: 'MyOrigin', type: 'String' },
      sourcetype: {
        kind: 'column',
        column: 'MyFormat',
        type: 'LowCardinality(String)',
      },
      _time: {
        kind: 'column',
        column: 'EventTime',
        type: "DateTime64(9, 'UTC')",
      },
      _raw: {
        kind: 'column',
        column: 'RetainedOriginal',
        type: 'String',
        retention: 'operator-declared-verbatim',
      },
    },
  });
  expect((fixture.read() as any).__v).toBe(1);
  const {
    fieldMappings: _mapping,
    __v: _version,
    ...unchanged
  } = fixture.read() as unknown as Record<string, unknown>;
  expect(JSON.parse(JSON.stringify(unchanged))).toEqual(JSON.parse(before));
  expect(mockNativeQuery).toHaveBeenCalledTimes(1);
  const query = mockNativeQuery.mock.calls[0][0];
  expect(query.query).toMatch(/^DESCRIBE /);
  expect(Object.values(query.query_params)).toEqual(['my', 'custom_logs']);
  expect(query.clickhouse_settings).toMatchObject({
    readonly: '2',
    max_execution_time: 5,
    max_result_rows: '10000',
  });
  expect(mockNativeClose).toHaveBeenCalledTimes(1);
});

async function saveFixtureMappings() {
  const fixture = mappingFixture();
  expect(
    (
      await call(`/sources/${sourceId}/field-mappings`, {
        method: 'PUT',
        role: 'operator',
        body: { expectedRevision: 0, mappings },
      })
    ).status,
  ).toBe(200);
  return fixture;
}

it.each([
  ['RetainedOriginal', undefined],
  ['RetainedOriginal', 'Map(String, String)'],
  ['EventTime', 'String'],
  ['MyOrigin', 'UInt64'],
  ['MyFormat', 'Array(String)'],
])(
  'refuses unavailable or unsupported mapped column %s (%s)',
  async (name, type) => {
    await saveFixtureMappings();
    const changed = columns.flatMap(column =>
      column.name !== name ? [column] : type ? [{ name, type }] : [],
    );
    mockNativeQuery.mockResolvedValue({
      json: async () => ({ data: changed }),
    });
    const result = await call(
      `/sources/${sourceId}/field-mappings?index=my_firewall`,
    );
    expect(result.status).toBe(409);
    expect(result.text).toContain(name);
    expect(result.text).toMatch(/column|type/);
    expect(mockNativeClose).toHaveBeenCalledTimes(1);
  },
);

it.each(['table', 'connection', 'event time', 'mapped time'])(
  'refuses a stale %s binding before reading any table',
  async changed => {
    const fixture = await saveFixtureMappings();
    const stored = fixture.read() as any;
    if (changed === 'table') stored.from.tableName = 'foreign_logs';
    if (changed === 'connection')
      stored.connection = new mongoose.Types.ObjectId(foreignTeam);
    if (changed === 'event time')
      stored.timestampValueExpression = 'IngestTime';
    if (changed === 'mapped time')
      stored.fieldMappings.mappings._time = 'IngestTime';
    const result = await call(
      `/sources/${sourceId}/field-mappings?index=my_firewall`,
    );
    expect(result.status).toBe(409);
    expect(result.text).toMatch(/changed|time/);
    expect(mockNativeQuery).not.toHaveBeenCalled();
  },
);

it('reports metadata failures without upstream details and closes the reader', async () => {
  await saveFixtureMappings();
  mockNativeQuery.mockRejectedValue(
    new Error('upstream connection details must stay private'),
  );
  const result = await call(
    `/sources/${sourceId}/field-mappings?index=my_firewall`,
  );
  expect(result.status).toBe(503);
  expect(result.text).toContain('Table fields are unavailable');
  expect(result.text).not.toContain('upstream connection details');
  expect(mockNativeClose).toHaveBeenCalledTimes(1);
});

it('aborts a stalled metadata read at the mapping deadline', async () => {
  await saveFixtureMappings();
  mockNativeQuery.mockImplementation(() => new Promise(() => {}));
  jest.useFakeTimers();
  try {
    const pending = call(
      `/sources/${sourceId}/field-mappings?index=my_firewall`,
    );
    await jest.advanceTimersByTimeAsync(5001);
    expect((await pending).status).toBe(503);
    expect(mockNativeQuery.mock.calls[0][0].abort_signal.aborted).toBe(true);
    expect(mockNativeClose).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it.each(['viewer', 'analyst'])(
  'refuses %s mapping writes before any source lookup',
  async role => {
    const fixture = mappingFixture();
    const result = await call(`/sources/${sourceId}/field-mappings`, {
      method: 'PUT',
      role,
      body: { expectedRevision: 0, mappings },
    });
    expect(result.status).toBe(403);
    expect(fixture.find).not.toHaveBeenCalled();
    expect(fixture.write).not.toHaveBeenCalled();
  },
);

it.each(['GET', 'PUT'])(
  'refuses signed-out %s mapping requests',
  async method => {
    const fixture = mappingFixture();
    expect(
      (
        await call(`/sources/${sourceId}/field-mappings?index=my_firewall`, {
          method,
          signedIn: false,
          body: { expectedRevision: 0, mappings },
        })
      ).status,
    ).toBe(401);
    expect(fixture.find).not.toHaveBeenCalled();
    expect(fixture.write).not.toHaveBeenCalled();
    expect(mockNativeQuery).not.toHaveBeenCalled();
  },
);

it.each(['GET', 'PUT'])(
  'refuses a foreign source for %s with no storage write or table read',
  async method => {
    const fixture = mappingFixture();
    expect(
      (
        await call(`/sources/${foreignTeam}/field-mappings?index=my_firewall`, {
          method,
          role: 'operator',
          body: { expectedRevision: 0, mappings },
        })
      ).status,
    ).toBe(404);
    expect(fixture.find).toHaveBeenCalledWith({ _id: foreignTeam, team });
    expect(fixture.write).not.toHaveBeenCalled();
    expect(mockNativeQuery).not.toHaveBeenCalled();
  },
);

it('refuses another logical dataset and never treats it as a table name', async () => {
  await saveFixtureMappings();
  const result = await call(
    `/sources/${sourceId}/field-mappings?index=foreign_logs`,
  );
  expect(result.status).toBe(404);
  expect(result.text).toContain('Dataset is not mapped');
  expect(mockNativeQuery).not.toHaveBeenCalled();
});

it('retains installation-owned and exact-read write restrictions on the new mapping route', async () => {
  const fixture = mappingFixture();
  process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
  const put = () =>
    call(`/sources/${sourceId}/field-mappings`, {
      method: 'PUT',
      role: 'owner',
      body: { expectedRevision: 0, mappings },
    });
  expect((await put()).status).toBe(403);
  expect(fixture.find).not.toHaveBeenCalled();
  delete process.env.CLICKSEC_SUPPORTED_PROFILE;
  (fixture.read() as any).from.clicksecExactRead = 'event-id-v1';
  expect((await put()).status).toBe(403);
  expect(fixture.write).not.toHaveBeenCalled();
});

it('refuses a foreign source connection for both saving and resolution', async () => {
  const fixture = await saveFixtureMappings();
  fixture.write.mockClear();
  jest.mocked(Connection.exists).mockResolvedValue(null);
  for (const method of ['GET', 'PUT']) {
    expect(
      (
        await call(`/sources/${sourceId}/field-mappings?index=my_firewall`, {
          method,
          role: 'operator',
          body: { expectedRevision: 1, mappings },
        })
      ).status,
    ).toBe(403);
  }
  expect(Connection.exists).toHaveBeenLastCalledWith({ _id: connection, team });
  expect(fixture.write).not.toHaveBeenCalled();
  expect(mockNativeQuery).not.toHaveBeenCalled();
});

it.each(['connection', 'database'])(
  'retains the managed %s binding during resolution',
  async mismatch => {
    await saveFixtureMappings();
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValue({
      teamId: team,
      connectionId: mismatch === 'connection' ? foreignTeam : connection,
      database: mismatch === 'database' ? 'another_database' : 'my',
      host: 'http://example.test:8123',
      username: 'fixture_reader',
      password: '',
    });
    const result = await call(
      `/sources/${sourceId}/field-mappings?index=my_firewall`,
    );
    expect(result.status).toBe(403);
    expect(mockNativeQuery).not.toHaveBeenCalled();
  },
);

it.each([
  { ...mappings, _time: 'IngestTime' },
  { ...mappings, source: "Attributes['source']" },
  { ...mappings, sourcetype: 'format; SELECT 1' },
  { ...mappings, index: 'my.foreign_logs' },
  { ...mappings, _raw: { column: 'NormalizedMessage' } },
  { ...mappings, _raw: { ...mappings._raw, retention: 'reconstructed' } },
  { ...mappings, _raw: { ...mappings._raw, evidence: '  ' } },
  { ...mappings, databaseName: 'foreign' },
])(
  'refuses unproved raw, time, SQL, nested or target mappings (%j)',
  async invalid => {
    const fixture = mappingFixture();
    const result = await call(`/sources/${sourceId}/field-mappings`, {
      method: 'PUT',
      role: 'operator',
      body: { expectedRevision: 0, mappings: invalid },
    });
    expect(result.status).toBe(400);
    expect(fixture.write).not.toHaveBeenCalled();
    expect(mockNativeQuery).not.toHaveBeenCalled();
  },
);

it('reports missing mappings even when the body and table labels look familiar', async () => {
  mappingFixture();
  const result = await call(
    `/sources/${sourceId}/field-mappings?index=my_firewall`,
  );
  expect(result.status).toBe(409);
  expect(result.text).toContain('Mappings are missing');
  expect(mockNativeQuery).not.toHaveBeenCalled();
});

it('saves the next mapping revision with a guarded partial update and reports concurrent source changes', async () => {
  const fixture = await saveFixtureMappings();
  const next = { ...mappings, source: 'AnotherOrigin' };
  const updated = await call(`/sources/${sourceId}/field-mappings`, {
    method: 'PUT',
    role: 'operator',
    body: { expectedRevision: 1, mappings: next },
  });
  expect(updated.status).toBe(200);
  expect(JSON.parse(updated.text)).toMatchObject({
    revision: 2,
    mappings: next,
  });
  expect(fixture.write).toHaveBeenLastCalledWith(
    expect.objectContaining({
      _id: sourceId,
      team,
      connection: new mongoose.Types.ObjectId(connection),
      from: source.from,
      timestampValueExpression: 'EventTime',
      disabled: { $ne: true },
      'fieldMappings.revision': 1,
      __v: 1,
    }),
    { $set: { fieldMappings: JSON.parse(updated.text) }, $inc: { __v: 1 } },
    { new: true, runValidators: true },
  );
  fixture.write.mockResolvedValueOnce(null);
  const conflict = await call(`/sources/${sourceId}/field-mappings`, {
    method: 'PUT',
    role: 'operator',
    body: { expectedRevision: 1, mappings },
  });
  expect(conflict.status).toBe(409);
  expect(conflict.text).toContain('reload');
});

it.each([
  '&team=foreign',
  '&tableName=foreign',
  '&readonly=0',
  '&max_execution_time=0',
])('refuses resolution authority/limit overrides %s', async query => {
  const fixture = mappingFixture();
  expect(
    (
      await call(
        `/sources/${sourceId}/field-mappings?index=my_firewall${query}`,
      )
    ).status,
  ).toBe(400);
  expect(fixture.find).not.toHaveBeenCalled();
  expect(mockNativeQuery).not.toHaveBeenCalled();
});

it('keeps resolved event time, origin, format and exact raw bytes through native query rendering and the viewer proxy', async () => {
  const fixture = await saveFixtureMappings();
  const result = await call(
    `/sources/${sourceId}/field-mappings?index=my_firewall`,
  );
  const resolved = JSON.parse(result.text);
  const nativeSource = {
    ...source,
    fieldMappings: (fixture.read() as any).fieldMappings,
  };
  const dateRange: [Date, Date] = [
    new Date('2026-10-19T10:15:00Z'),
    new Date('2026-10-19T10:16:00Z'),
  ];
  const config = buildSearchChartConfig(nativeSource, {
    where: '',
    whereLanguage: 'sql',
    dateRange,
    dateRangeStartInclusive: true,
    dateRangeEndInclusive: false,
    select: `${resolved.fields._raw.column} AS _raw, ${resolved.fields._time.column} AS _time, ${resolved.fields.source.column} AS source, ${resolved.fields.sourcetype.column} AS sourcetype`,
  });
  const metadata = {
    getColumns: async () => columns,
    getMaterializedColumnsLookupTable: async () => null,
    getColumn: async ({ column }: { column: string }) =>
      columns.find(c => c.name === column),
    getTableMetadata: async () => ({ primary_key: 'EventTime' }),
    getSkipIndices: async () => [],
    getSetting: async () => undefined,
    isClickHouseCloud: async () => false,
  } as unknown as Metadata;
  const query = await renderChartConfig(
    { ...config, limit: { limit: 10 } },
    metadata,
    undefined,
  );
  const sql = parameterizedQueryToSql({ sql: query.sql, params: query.params });
  expect(sql).toContain('RetainedOriginal AS _raw');
  expect(sql).toContain('MyOrigin AS source');
  expect(sql).toContain('MyFormat AS sourcetype');
  expect(sql).toMatch(/EventTime >=/);
  expect(sql).toMatch(/EventTime </);
  expect(sql).not.toMatch(/IngestTime|NormalizedMessage|my_firewall/);
  expect(config.from).toEqual(source.from);
  expect(config.dateRange).toEqual(dateRange);
  const raw = Buffer.from(myEvent.originalBase64, 'base64');
  mockProxyData = [
    {
      _raw: raw.toString('utf8'),
      _time: myEvent.eventTime,
      source: myEvent.origin,
      sourcetype: myEvent.format,
    },
  ];
  const response = await call('/clickhouse-proxy/', {
    method: 'POST',
    body: sql,
  });
  if (response.status !== 200) throw new Error(response.text);
  expect(response).toMatchObject({ status: 200 });
  const [row] = JSON.parse(response.text).data;
  expect(row._time).toBe(myEvent.eventTime);
  expect(row._time).not.toBe(myEvent.ingestTime);
  expect(row.source).toBe(myEvent.origin);
  expect(row.sourcetype).toBe(myEvent.format);
  expect(Buffer.from(row._raw, 'utf8')).toEqual(raw);
  expect(createHash('sha256').update(row._raw, 'utf8').digest('hex')).toBe(
    myEvent.originalSHA256,
  );
  expect(row._raw).not.toBe(myEvent.normalizedMessage);
});

it('keeps stricter configured resource ceilings for mapping metadata', async () => {
  await saveFixtureMappings();
  jest.spyOn(queryLimits, 'getManagedProxyQueryLimits').mockResolvedValue({
    maxExecutionSeconds: 1,
    maxMemoryBytes: 16777216,
    maxThreads: 1,
    maxConcurrentQueries: 1,
  });
  const result = await call(
    `/sources/${sourceId}/field-mappings?index=my_firewall`,
  );
  expect(result.status).toBe(200);
  expect(mockNativeQuery.mock.calls[0][0].clickhouse_settings).toMatchObject({
    readonly: '2',
    max_execution_time: 1,
    max_memory_usage: '16777216',
    max_threads: 1,
  });
});

it('previews SPL through viewer authorization and fresh mappings without executing or saving the query', async () => {
  const fixture = await saveFixtureMappings();
  fixture.write.mockClear();
  const params = new URLSearchParams({
    query: 'index=my_firewall',
    from: '2026-10-19T00:00:00.000Z',
    to: '2026-10-19T01:00:00.000Z',
  });
  const url = `/sources/${sourceId}/spl-preview?${params}`;
  const result = await call(url);
  expect(result.status).toBe(200);
  expect(JSON.parse(result.text)).toMatchObject({
    execution: 'preview-only',
    sourceId,
    mappingRevision: 1,
    dataset: 'my_firewall',
    equivalence: 'unverified',
  });
  expect(JSON.parse(result.text).sql).toContain('FROM `my`.`custom_logs`');
  expect(mockNativeQuery).toHaveBeenCalledTimes(1);
  expect(mockNativeQuery.mock.calls[0][0].query).toMatch(/^DESCRIBE /);
  expect(fixture.write).not.toHaveBeenCalled();
  expect(mockForward).not.toHaveBeenCalled();
  fixture.find.mockClear();
  mockNativeQuery.mockClear();
  expect((await call(url, { signedIn: false })).status).toBe(401);
  expect(fixture.find).not.toHaveBeenCalled();
  expect(mockNativeQuery).not.toHaveBeenCalled();
});

function previewUrl(
  query = 'index=my_firewall',
  id = sourceId,
  extra: Record<string, string> = {},
) {
  return `/sources/${id}/spl-preview?${new URLSearchParams({ query, from: '2026-10-19T00:00:00.000Z', to: '2026-10-19T01:00:00.000Z', ...extra })}`;
}
it.each([
  ['missing mappings', 409, 'MAPPING_REQUIRED'],
  ['foreign source', 404, 'SOURCE_UNAVAILABLE'],
  ['foreign dataset', 404, 'UNAUTHORIZED_DATASET'],
  ['stale binding', 409, 'MAPPING_REQUIRED'],
  ['exact read', 403, 'EXACT_READ_MAPPING_UNAVAILABLE'],
])(
  'returns a precise SPL preview dependency error for %s before reading data',
  async (mode, status, code) => {
    const fixture = await saveFixtureMappings();
    const stored = fixture.read() as any;
    if (mode === 'missing mappings') delete stored.fieldMappings;
    if (mode === 'stale binding') stored.from.tableName = 'changed';
    if (mode === 'exact read') stored.from.clicksecExactRead = 'event-id-v1';
    fixture.write.mockClear();
    const result = await call(
      previewUrl(
        mode === 'foreign dataset'
          ? 'index=tenant_b_authentication'
          : 'index=my_firewall',
        mode === 'foreign source' ? foreignTeam : sourceId,
      ),
    );
    expect(result.status).toBe(status);
    expect(JSON.parse(result.text)).toMatchObject({ code });
    expect(mockNativeQuery).not.toHaveBeenCalled();
    expect(mockForward).not.toHaveBeenCalled();
    expect(fixture.write).not.toHaveBeenCalled();
  },
);
it.each(['team', 'tableName', 'readonly', 'max_execution_time'])(
  'refuses SPL preview %s overrides before resolution',
  async key => {
    const fixture = await saveFixtureMappings();
    fixture.find.mockClear();
    expect(
      (await call(previewUrl('index=my_firewall', sourceId, { [key]: '0' })))
        .status,
    ).toBe(400);
    expect(fixture.find).not.toHaveBeenCalled();
    expect(mockNativeQuery).not.toHaveBeenCalled();
  },
);
it('keeps translated SQL on the existing read-only guard and bounded managed proxy path', async () => {
  await saveFixtureMappings();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue({
    teamId: team,
    connectionId: connection,
    database: 'my',
    host: 'http://example.test:8123',
    username: 'fixture_reader',
    password: '',
  });
  const result = await call(previewUrl('index=my_firewall | stats count'));
  expect(result.status).toBe(200);
  const sql = JSON.parse(result.text).sql;
  const forwarded = await call(
    '/clickhouse-proxy?readonly=0&max_execution_time=0&max_result_rows=0',
    { method: 'POST', body: sql },
  );
  expect(forwarded.status).toBe(200);
  expect(mockForward.mock.calls[0][0]).toBe(sql);
  const path = new URL(mockForward.mock.calls[0][1], 'http://fixture.invalid');
  expect(path.searchParams.get('readonly')).toBe('2');
  expect(Number(path.searchParams.get('max_result_rows'))).toBeGreaterThan(0);
  expect(Number(path.searchParams.get('max_execution_time'))).toBeGreaterThan(
    0,
  );
  mockForward.mockClear();
  expect(
    (
      await call('/clickhouse-proxy', {
        method: 'POST',
        body: sql + '; DROP TABLE my.custom_logs',
      })
    ).status,
  ).toBe(403);
  expect(mockForward).not.toHaveBeenCalled();
});

describe.each(['databaseName', 'tableName'] as const)(
  'SPL preview binding %s',
  bindingKey => {
    it.each([
      ['custom_logs', '`custom_logs`'],
      ['custom_logs\\', '`custom_logs\\\\`'],
      ['custom\\logs', '`custom\\\\logs`'],
      ['custom_logs\\\\', '`custom_logs\\\\\\\\`'],
      ['custom\\nlogs', '`custom\\\\nlogs`'],
      ['custom\\` ; DROP TABLE x --', '`custom\\\\`` ; DROP TABLE x --`'],
    ])(
      'faithfully serializes %j while retaining the read-only gate',
      async (name, quoted) => {
        const fixture = await saveFixtureMappings();
        const stored = fixture.read() as {
          from: { databaseName: string; tableName: string };
          fieldMappings: {
            boundTo: { databaseName: string; tableName: string };
          };
        };
        stored.from[bindingKey] = name;
        stored.fieldMappings.boundTo[bindingKey] = name;
        const resolved = await call(
          `/sources/${sourceId}/field-mappings?index=my_firewall`,
        );
        expect(resolved.status).toBe(200);
        expect(JSON.parse(resolved.text).boundTo[bindingKey]).toBe(name);
        const result = await call(previewUrl());
        expect(result.status).toBe(200);
        const preview = JSON.parse(result.text);
        expect(preview.binding[bindingKey]).toBe(name);
        expect(preview.sql).toContain(
          bindingKey === 'databaseName'
            ? `FROM ${quoted}.\`custom_logs\` AS \`__spl_source\``
            : `FROM \`my\`.${quoted} AS \`__spl_source\``,
        );
        expect(() => assertReadOnlySql(preview.sql)).not.toThrow();
        expect(() =>
          assertReadOnlySql(preview.sql + '; DROP TABLE my.custom_logs'),
        ).toThrow();
        expect(mockNativeQuery).toHaveBeenCalledTimes(2);
        for (const [request] of mockNativeQuery.mock.calls) {
          expect(request.query).toMatch(/^DESCRIBE /);
          expect(Object.values(request.query_params)).toEqual([
            ...new Set([stored.from.databaseName, stored.from.tableName]),
          ]);
        }
      },
    );
  },
);

it('runs inspected SPL through fresh metadata and the native guarded proxy as a viewer', async () => {
  await saveFixtureMappings();
  const preview = JSON.parse(
    (await call(previewUrl('index=my_firewall | stats count'))).text,
  );
  mockProxyData = [{ count: '7' }];
  const result = await call('/clickhouse-proxy/spl', {
    method: 'POST',
    body: { provenance: preview.provenance, inspection: preview.inspection },
  });
  expect(result.status).toBe(200);
  expect(JSON.parse(result.text).data).toEqual([{ count: '7' }]);
  expect(mockNativeQuery).toHaveBeenCalledTimes(2);
  expect(mockForward).toHaveBeenCalledTimes(1);
  expect(mockForward.mock.calls[0][0]).toBe(preview.sql);
  const params = new URL(mockForward.mock.calls[0][1], 'http://fixture.invalid')
    .searchParams;
  expect(params.get('readonly')).toBe('2');
  expect(params.get('default_format')).toBe('JSON');
  expect(params.get('max_result_rows')).toBe('1000');
  expect(params.get('result_overflow_mode')).toBe('throw');
  expect(Number(params.get('max_execution_time'))).toBeGreaterThan(0);
  expect(Number(params.get('max_memory_usage'))).toBeGreaterThan(0);
  expect(Number(params.get('max_result_bytes'))).toBeGreaterThan(0);
  expect(preview.provenance).toMatchObject({
    language: 'spl',
    originalQuery: 'index=my_firewall | stats count',
    sourceId,
    connectionId: connection,
    mappingRevision: 1,
    time: {
      from: '2026-10-19T00:00:00.000Z',
      to: '2026-10-19T01:00:00.000Z',
      zone: 'UTC',
      bounds: '[from,to)',
    },
  });
  expect(preview.provenance.sql).toBeUndefined();
});

const savedId = '64b000000000000000000006';
function savedFixture() {
  let stored:
    | ReturnType<InstanceType<typeof SavedSearch>['toObject']>
    | undefined;
  const populate = (value: unknown) =>
    Object.assign(Promise.resolve(value), { populate: async () => value });
  const create = jest.spyOn(SavedSearch, 'create').mockImplementation((async (
    data: object,
  ) => {
    const doc = new SavedSearch({ ...data, _id: savedId });
    await doc.validate();
    stored = doc.toObject();
    return doc;
  }) as typeof SavedSearch.create);
  jest
    .spyOn(SavedSearch, 'find')
    .mockImplementation(((filter: { team: string }) =>
      populate(
        stored && filter.team === team ? [SavedSearch.hydrate(stored)] : [],
      )) as unknown as typeof SavedSearch.find);
  const find = jest
    .spyOn(SavedSearch, 'findOne')
    .mockImplementation(((filter: { team: string; _id: string }) =>
      populate(
        stored && filter.team === team && filter._id === savedId
          ? SavedSearch.hydrate(stored)
          : null,
      )) as unknown as typeof SavedSearch.findOne);
  jest
    .spyOn(Alert, 'find')
    .mockReturnValue({ populate: async () => [] } as unknown as ReturnType<
      typeof Alert.find
    >);
  return { create, find, read: () => stored };
}
it('saves original SPL and provenance, reloads it from saved searches, and reinspects before rerunning', async () => {
  await saveFixtureMappings();
  const saved = savedFixture();
  const preview = JSON.parse(
    (await call(previewUrl('index=my_firewall | stats count'))).text,
  );
  const body = {
    name: 'Firewall count',
    tags: ['triage'],
    provenance: preview.provenance,
    inspection: preview.inspection,
  };
  expect(
    (await call('/saved-search/spl', { method: 'POST', body })).status,
  ).toBe(403);
  expect(saved.create).not.toHaveBeenCalled();
  const write = await call('/saved-search/spl', {
    method: 'POST',
    role: 'analyst',
    body,
  });
  expect(write.status).toBe(200);
  expect(saved.create).toHaveBeenCalledTimes(1);
  expect(mockForward).not.toHaveBeenCalled();
  const list = JSON.parse((await call('/saved-search')).text);
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({
    id: savedId,
    source: sourceId,
    spl: preview.provenance,
  });
  expect(list[0].spl.sql).toBeUndefined();
  expect(list[0].spl.inspection).toBeUndefined();
  // Legacy consumers have a refuse-all placeholder; SPL is never a Lucene filter.
  expect(list[0]).toMatchObject({
    select: '',
    where: '0',
    whereLanguage: 'sql',
  });
  const reload = await call(`/saved-search/${savedId}/spl-preview`);
  expect(reload.status).toBe(200);
  const fresh = JSON.parse(reload.text);
  expect(fresh.sql).toBe(preview.sql);
  expect(fresh.provenance).toEqual(list[0].spl);
  const run = await call('/clickhouse-proxy/spl', {
    method: 'POST',
    body: {
      provenance: fresh.provenance,
      inspection: fresh.inspection,
      savedSearchId: savedId,
    },
  });
  expect(run.status).toBe(200);
  expect(mockForward.mock.calls[0][0]).toBe(preview.sql);
});

it('refuses native source filters that the SPL compiler cannot preserve', async () => {
  const fixture = await saveFixtureMappings();
  (fixture.read() as any).tableFilterExpression = "MyOrigin = 'restricted'";
  const result = await call(previewUrl());
  expect(result.status).toBe(409);
  expect(result.text).toContain('SOURCE_FILTER_UNSUPPORTED');
  expect(mockForward).not.toHaveBeenCalled();
});

it('refuses a mapping revision changed while fresh metadata is being read', async () => {
  const fixture = await saveFixtureMappings();
  const preview = JSON.parse((await call(previewUrl())).text);
  mockNativeQuery.mockImplementation(async () => ({
    json: async () => {
      (fixture.read() as any).fieldMappings.revision++;
      return { data: columns };
    },
  }));
  const result = await call('/clickhouse-proxy/spl', {
    method: 'POST',
    body: { provenance: preview.provenance, inspection: preview.inspection },
  });
  expect(result.status).toBe(409);
  expect(mockForward).not.toHaveBeenCalled();
});

it('refuses a changed connection target even when its id and schema are unchanged', async () => {
  await saveFixtureMappings();
  const preview = JSON.parse((await call(previewUrl())).text);
  jest.spyOn(Connection, 'findOne').mockReturnValue({
    select: () => ({
      exec: async () =>
        new Connection({
          _id: connection,
          team,
          host: 'http://changed.test:8123',
        }),
    }),
  } as unknown as ReturnType<typeof Connection.findOne>);
  const result = await call('/clickhouse-proxy/spl', {
    method: 'POST',
    body: { provenance: preview.provenance, inspection: preview.inspection },
  });
  expect(result.status).toBe(409);
  expect(mockForward).not.toHaveBeenCalled();
});

it('refuses unsigned SPL creation and query replacement through ordinary saved-search writers', async () => {
  await saveFixtureMappings();
  const saved = savedFixture();
  const preview = JSON.parse((await call(previewUrl())).text);
  const ordinary = {
    name: 'ordinary',
    select: '',
    where: '',
    whereLanguage: 'lucene',
    source: sourceId,
    tags: [],
  };
  const injected = await call('/saved-search', {
    method: 'POST',
    role: 'analyst',
    body: { ...ordinary, spl: preview.provenance },
  });
  expect(injected.status).toBe(400);
  expect(saved.create).not.toHaveBeenCalled();
  await call('/saved-search/spl', {
    method: 'POST',
    role: 'analyst',
    body: {
      name: 'SPL',
      tags: [],
      provenance: preview.provenance,
      inspection: preview.inspection,
    },
  });
  const write = jest
    .spyOn(SavedSearch, 'findOneAndUpdate')
    .mockResolvedValue(null);
  await expect(
    updateSavedSearch(team, savedId, ordinary as any),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(write).not.toHaveBeenCalled();
});

it.each([
  'mapping revision',
  'schema',
  'removed field',
  'missing mapping',
  'source removed',
  'source disabled',
  'connection revoked',
  'managed database',
])(
  'refuses inspected SPL after %s changes before execution or saving',
  async change => {
    const fixture = await saveFixtureMappings();
    const saved = savedFixture();
    const preview = JSON.parse(
      (
        await call(
          previewUrl(
            'index=my_firewall | where NormalizedMessage="allowed" | stats count',
          ),
        )
      ).text,
    );
    const stored = fixture.read() as any;
    if (change === 'mapping revision') stored.fieldMappings.revision++;
    if (change === 'missing mapping') delete stored.fieldMappings;
    if (change === 'source disabled') stored.disabled = true;
    if (change === 'source removed') fixture.find.mockResolvedValue(null);
    if (change === 'connection revoked')
      jest.spyOn(Connection, 'exists').mockResolvedValue(null);
    if (change === 'schema' || change === 'removed field')
      mockNativeQuery.mockResolvedValue({
        json: async () => ({
          data: columns.flatMap(c =>
            c.name === 'NormalizedMessage'
              ? change === 'schema'
                ? [{ ...c, type: 'LowCardinality(String)' }]
                : []
              : [c],
          ),
        }),
      });
    if (change === 'managed database')
      jest.mocked(getClicksecManagedReadBinding).mockResolvedValue({
        teamId: team,
        connectionId: connection,
        database: 'other_database',
        host: 'http://example.test:8123',
        username: 'reader',
        password: '',
      });
    const payload = {
      provenance: preview.provenance,
      inspection: preview.inspection,
    };
    for (const [url, role, body] of [
      ['/clickhouse-proxy/spl', 'viewer', payload],
      ['/saved-search/spl', 'analyst', { ...payload, name: 'stale', tags: [] }],
    ] as const) {
      const result = await call(url, { method: 'POST', role, body });
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(result.status).toBeLessThan(500);
    }
    expect(mockForward).not.toHaveBeenCalled();
    expect(saved.create).not.toHaveBeenCalled();
  },
);

it.each([
  'query',
  'time',
  'compiler',
  'serializer',
  'mapping',
  'schema',
  'signature',
  'session',
  'user',
  'team',
  'expired',
  'signed out',
  'extra SQL',
  'override',
])(
  'refuses %s tampering or stale inspection before metadata and data reads',
  async change => {
    const fixture = await saveFixtureMappings();
    const preview = JSON.parse((await call(previewUrl())).text);
    const body = {
      provenance: structuredClone(preview.provenance),
      inspection: { ...preview.inspection },
    };
    const options: Parameters<typeof call>[1] = { method: 'POST', body };
    let url = '/clickhouse-proxy/spl';
    if (change === 'query') body.provenance.originalQuery += ' | head 1';
    if (change === 'time') body.provenance.time.to = '2026-10-20T01:00:00.000Z';
    if (change === 'compiler') body.provenance.compilerVersion = 'future';
    if (change === 'serializer') body.provenance.serializerVersion = 'future';
    if (change === 'mapping') body.provenance.mappingRevision++;
    if (change === 'schema') body.provenance.schemaHash = 'f'.repeat(64);
    if (change === 'signature') body.inspection.token = 'f'.repeat(64);
    if (change === 'session') options.sessionId = 'other-session';
    if (change === 'user') options.actorUser = foreignTeam;
    if (change === 'team') options.actorTeam = foreignTeam;
    if (change === 'expired')
      jest.spyOn(Date, 'now').mockReturnValue(body.inspection.expiresAt + 1);
    if (change === 'signed out') options.signedIn = false;
    if (change === 'extra SQL') (body as any).sql = 'DROP TABLE my.custom_logs';
    if (change === 'override') url += '?readonly=0';
    mockNativeQuery.mockClear();
    fixture.find.mockClear();
    const result = await call(url, options);
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.status).toBeLessThan(500);
    expect(mockNativeQuery).not.toHaveBeenCalled();
    expect(fixture.find).not.toHaveBeenCalled();
    expect(mockForward).not.toHaveBeenCalled();
  },
);

it('preserves ordinary saved-search creation and reload without SPL provenance', async () => {
  const saved = savedFixture();
  const ordinary = {
    name: 'Legacy',
    select: 'EventTime',
    where: 'error',
    whereLanguage: 'lucene',
    source: sourceId,
    tags: ['legacy'],
  };
  const result = await call('/saved-search', {
    method: 'POST',
    role: 'analyst',
    body: ordinary,
  });
  expect(result.status).toBe(200);
  expect(JSON.parse(result.text)).toMatchObject(ordinary);
  const list = JSON.parse((await call('/saved-search')).text);
  expect(list[0]).toMatchObject(ordinary);
  expect(list[0].spl).toBeUndefined();
  expect(saved.create).toHaveBeenCalledTimes(1);
  expect(mockNativeQuery).not.toHaveBeenCalled();
});

it('refuses source query settings rather than silently dropping them', async () => {
  const fixture = await saveFixtureMappings();
  (fixture.read() as any).querySettings = [
    { setting: 'max_execution_time', value: '1' },
  ];
  const result = await call(previewUrl());
  expect(result.status).toBe(409);
  expect(result.text).toContain('SOURCE_SETTINGS_UNSUPPORTED');
  expect(mockForward).not.toHaveBeenCalled();
});

it('loads a saved SPL by id only for its current team and refuses changed saved provenance', async () => {
  await saveFixtureMappings();
  const saved = savedFixture();
  const preview = JSON.parse((await call(previewUrl())).text);
  await call('/saved-search/spl', {
    method: 'POST',
    role: 'analyst',
    body: {
      name: 'Saved',
      tags: [],
      provenance: preview.provenance,
      inspection: preview.inspection,
    },
  });
  const loaded = await call(`/saved-search/${savedId}`);
  expect(loaded.status).toBe(200);
  expect(JSON.parse(loaded.text).spl).toEqual(preview.provenance);
  expect(
    (await call(`/saved-search/${savedId}`, { actorTeam: foreignTeam })).status,
  ).toBe(404);
  const inspected = JSON.parse(
    (await call(`/saved-search/${savedId}/spl-preview`)).text,
  );
  (saved.read() as any).spl.originalQuery += ' | head 1';
  const run = await call('/clickhouse-proxy/spl', {
    method: 'POST',
    body: {
      provenance: inspected.provenance,
      inspection: inspected.inspection,
      savedSearchId: savedId,
    },
  });
  expect(run.status).toBe(409);
  expect((await call(`/saved-search/${savedId}/spl-preview`)).status).toBe(409);
  expect(mockForward).not.toHaveBeenCalled();
});

it('keeps translated managed reads within stricter native ceilings and distinguishes capacity from authorization', async () => {
  await saveFixtureMappings();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue({
    teamId: team,
    connectionId: connection,
    database: 'my',
    host: 'http://example.test:8123',
    username: 'reader',
    password: '',
  });
  jest.spyOn(queryLimits, 'getManagedProxyQueryLimits').mockResolvedValue({
    maxExecutionSeconds: 1,
    maxMemoryBytes: 16777216,
    maxThreads: 1,
    maxConcurrentQueries: 1,
  });
  const preview = JSON.parse((await call(previewUrl())).text);
  const body = {
    provenance: preview.provenance,
    inspection: preview.inspection,
  };
  expect(
    (await call('/clickhouse-proxy/spl', { method: 'POST', body })).status,
  ).toBe(200);
  const params = new URL(mockForward.mock.calls[0][1], 'http://fixture.invalid')
    .searchParams;
  expect(params.get('max_execution_time')).toBe('1');
  expect(params.get('max_memory_usage')).toBe('16777216');
  expect(params.get('max_threads')).toBe('1');
  mockForward.mockClear();
  jest
    .spyOn(queryPlaces, 'takeQueryPlace')
    .mockImplementation(async ({ managedReader }) => {
      // Reading the metadata takes a place too, before this one.
      if (!managedReader) return () => undefined;
      throw new Error('capacity');
    });
  const full = await call('/clickhouse-proxy/spl', { method: 'POST', body });
  expect(full.status).toBe(503);
  expect(full.text).toContain('capacity');
  expect(mockForward).not.toHaveBeenCalled();
});

it('refuses a source changed while execution waits for native reader capacity', async () => {
  const fixture = await saveFixtureMappings();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue({
    teamId: team,
    connectionId: connection,
    database: 'my',
    host: 'http://example.test:8123',
    username: 'reader',
    password: '',
  });
  const preview = JSON.parse((await call(previewUrl())).text);
  const release = jest.fn();
  jest
    .spyOn(queryPlaces, 'takeQueryPlace')
    .mockImplementation(async ({ managedReader }) => {
      if (!managedReader) return () => undefined;
      (fixture.read() as any).disabled = true;
      return release;
    });
  const result = await call('/clickhouse-proxy/spl', {
    method: 'POST',
    body: { provenance: preview.provenance, inspection: preview.inspection },
  });
  expect(result.status).toBe(409);
  expect(mockForward).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalled();
});

it('refuses scheduling saved SPL through the ordinary alert consumer', async () => {
  jest.spyOn(webhooks, 'webhookExists').mockResolvedValue(true);
  jest.spyOn(SavedSearch, 'findOne').mockResolvedValue(
    new SavedSearch({
      _id: savedId,
      team,
      source: sourceId,
      spl: { language: 'spl' },
    }),
  );
  await expect(
    validateAlertInput(new mongoose.Types.ObjectId(team), {
      source: AlertSource.SAVED_SEARCH,
      savedSearchId: savedId,
      channel: { type: 'webhook', webhookId: sourceId },
    } as any),
  ).rejects.toMatchObject({
    statusCode: 400,
    name: expect.stringContaining('SPL scheduling is unavailable'),
  });
});

const queuedBinding = () => ({
  teamId: team,
  connectionId: connection,
  database: 'my',
  host: 'http://example.test:8123',
  username: 'reader',
  password: 'synthetic-fixture-only',
});
it.each([
  'unchanged',
  'connection',
  'team',
  'database',
  'reader',
  'source database',
  'source connection',
])('rechecks queued SPL authority: %s', async change => {
  const fixture = await saveFixtureMappings();
  const binding = queuedBinding();
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockImplementation(async () => ({ ...binding }));
  const inspection = await call(previewUrl());
  expect(inspection.status).toBe(200);
  const preview = JSON.parse(inspection.text);
  const release = jest.fn();
  jest
    .spyOn(queryPlaces, 'takeQueryPlace')
    .mockImplementation(async ({ managedReader }) => {
      if (!managedReader) return () => undefined;
      if (change === 'connection') binding.connectionId = foreignTeam;
      if (change === 'team') binding.teamId = foreignTeam;
      if (change === 'database') binding.database = 'changed_database';
      if (change === 'reader') binding.username = 'changed_reader';
      if (change === 'source database')
        (fixture.read() as any).from.databaseName = 'changed_database';
      if (change === 'source connection')
        (fixture.read() as any).connection = foreignTeam;
      return release;
    });
  const result = await call('/clickhouse-proxy/spl', {
    method: 'POST',
    body: {
      provenance: preview.provenance,
      inspection: preview.inspection,
    },
  });
  if (change === 'unchanged') {
    expect(result.status).toBe(200);
    expect(mockForward).toHaveBeenCalledTimes(1);
  } else {
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.status).toBeLessThan(500);
    expect(mockForward).not.toHaveBeenCalled();
  }
  expect(release).toHaveBeenCalledTimes(1);
});

it.each([
  'unchanged',
  'tightened',
  'loosened',
  'capacity tightened',
  'unavailable',
])('refreshes queued SPL limits: %s', async change => {
  await saveFixtureMappings();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(queuedBinding());
  let admitted = false;
  const initial = {
    maxExecutionSeconds: change === 'loosened' ? 1 : 30,
    maxMemoryBytes: 134217728,
    maxThreads: 4,
    maxConcurrentQueries: 2,
  };
  const limits = { ...initial };
  jest
    .spyOn(queryLimits, 'getManagedProxyQueryLimits')
    .mockImplementation(async () => {
      if (admitted && change === 'unavailable')
        throw new Error('policy unavailable');
      return { ...limits };
    });
  const preview = JSON.parse((await call(previewUrl())).text);
  const release = jest.fn();
  jest
    .spyOn(queryPlaces, 'takeQueryPlace')
    .mockImplementation(async ({ managedReader }) => {
      if (!managedReader) return () => undefined;
      admitted = true;
      if (change === 'tightened')
        Object.assign(limits, {
          maxExecutionSeconds: 1,
          maxMemoryBytes: 67108864,
          maxThreads: 1,
        });
      if (change === 'loosened') limits.maxExecutionSeconds = 30;
      if (change === 'capacity tightened') limits.maxConcurrentQueries = 1;
      return release;
    });
  const result = await call('/clickhouse-proxy/spl', {
    method: 'POST',
    body: {
      provenance: preview.provenance,
      inspection: preview.inspection,
    },
  });
  if (change === 'unavailable' || change === 'capacity tightened') {
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(mockForward).not.toHaveBeenCalled();
  } else {
    expect(result.status).toBe(200);
    expect(mockForward).toHaveBeenCalledTimes(1);
    const params = new URL(
      mockForward.mock.calls[0][1],
      'http://fixture.invalid',
    ).searchParams;
    expect(Number(params.get('max_execution_time'))).toBe(
      Math.min(initial.maxExecutionSeconds, limits.maxExecutionSeconds),
    );
    expect(params.get('max_memory_usage')).toBe('67108864');
    expect(params.get('max_threads')).toBe('1');
    expect(params.get('readonly')).toBe('2');
  }
  expect(release).toHaveBeenCalledTimes(1);
});

it('excludes saved SPL from the native detection catalog while retaining native searches', async () => {
  const native = {
    _id: savedId,
    team,
    name: 'Native',
    source: sourceId,
    where: '',
    whereLanguage: 'sql',
  };
  const spl = {
    ...native,
    _id: sourceId,
    name: 'SPL',
    spl: { language: 'spl' },
  };
  const find = jest.spyOn(SavedSearch, 'find').mockImplementation(((
    filter: any,
  ) => ({
    select: () => ({
      sort: () => ({
        limit: () => ({
          lean: async () =>
            [native, spl, { ...native, team: foreignTeam }].filter(
              doc =>
                doc.team === filter.team.toString() &&
                (!('spl' in filter) || (doc as any).spl == null),
            ),
        }),
      }),
    }),
  })) as any);
  jest.spyOn(webhooks, 'getTeamWebhooks').mockResolvedValue(new Map());
  const result = await call('/consumer/catalog', {
    consumerRouter: detections,
  });
  expect(result.status).toBe(200);
  expect(JSON.parse(result.text).data.savedSearches).toEqual([native]);
  expect(find.mock.calls[0][0]).toMatchObject({ spl: null });
});

it.each([
  ['external', 'native'],
  ['external', 'SPL'],
  ['MCP', 'native'],
  ['MCP', 'SPL'],
])(
  'preserves %s detail and metadata edits for %s saved queries',
  async (consumer, language) => {
    await saveFixtureMappings();
    const saved = savedFixture();
    const preview = JSON.parse((await call(previewUrl())).text);
    const result =
      language === 'SPL'
        ? await call('/saved-search/spl', {
            method: 'POST',
            role: 'analyst',
            body: {
              name: 'Original',
              tags: [],
              provenance: preview.provenance,
              inspection: preview.inspection,
            },
          })
        : await call('/saved-search', {
            method: 'POST',
            role: 'analyst',
            body: {
              name: 'Original',
              tags: [],
              source: sourceId,
              select: 'EventTime',
              where: 'NormalizedMessage = 1',
              whereLanguage: 'sql',
            },
          });
    expect(result.status).toBe(200);
    const original = SavedSearch.hydrate(saved.read()).toObject();
    const write = jest
      .spyOn(SavedSearch, 'findOneAndUpdate')
      .mockImplementation((async (_filter: unknown, data: any) => {
        Object.assign(saved.read()!, data);
        return SavedSearch.hydrate(saved.read());
      }) as any);
    const registerTool = jest.fn();
    const registrar = {
      context: { teamId: team, userId: '64b000000000000000000005' },
      registerTool,
    } as unknown as ToolRegistrar;
    let detail: any;
    if (consumer === 'external') {
      const response = await call('/api/v2/saved-searches/' + savedId, {
        consumerRouter: externalSavedSearches,
        consumerMount: '/api/v2/saved-searches',
      });
      expect(response.status).toBe(200);
      detail = JSON.parse(response.text).data;
    } else {
      registerGetSavedSearch(registrar);
      const [, config, handler] = registerTool.mock.calls[0];
      detail = JSON.parse(
        (await handler(config.inputSchema.parse({ id: savedId }))).content[0]
          .text,
      );
    }
    if (language === 'SPL') {
      expect(detail).toMatchObject({
        queryLanguage: 'spl',
        spl: preview.provenance,
      });
    } else {
      expect(detail).toMatchObject({
        select: 'EventTime',
        where: 'NormalizedMessage = 1',
        whereLanguage: 'sql',
      });
      expect(detail).not.toHaveProperty('spl');
    }
    const input = { ...detail, name: 'Renamed', tags: ['retained'] };
    let updated: any;
    if (consumer === 'external') {
      const response = await call('/api/v2/saved-searches/' + savedId, {
        method: 'PUT',
        role: 'analyst',
        consumerRouter: externalSavedSearches,
        consumerMount: '/api/v2/saved-searches',
        body: input,
      });
      expect(response.status).toBe(200);
      updated = JSON.parse(response.text).data;
    } else {
      registerTool.mockClear();
      registerSaveSavedSearch(registrar);
      const [, config, handler] = registerTool.mock.calls[0];
      updated = JSON.parse(
        (await handler(config.inputSchema.parse(input))).content[0].text,
      );
    }
    expect(updated).toMatchObject({ name: 'Renamed', tags: ['retained'] });
    expect(write).toHaveBeenCalledTimes(1);
    expect(saved.read()).toMatchObject({
      select: original.select,
      where: original.where,
      whereLanguage: original.whereLanguage,
    });
    if (language === 'SPL') {
      expect(updated).toMatchObject({
        queryLanguage: 'spl',
        spl: preview.provenance,
      });
      expect(SavedSearch.hydrate(saved.read()).spl).toEqual(preview.provenance);
    }
  },
);

it.each(
  ['external', 'MCP'].flatMap(consumer =>
    [
      'echoed original',
      'language only',
      'provenance only',
      'empty provenance',
      'null provenance',
    ].map(marker => [consumer, marker]),
  ),
)(
  'refuses %s SPL creation before stripping markers: %s',
  async (consumer, marker) => {
    await saveFixtureMappings();
    const saved = savedFixture();
    const preview = JSON.parse((await call(previewUrl())).text);
    expect(
      (
        await call('/saved-search/spl', {
          method: 'POST',
          role: 'analyst',
          body: {
            name: 'Original',
            tags: [],
            provenance: preview.provenance,
            inspection: preview.inspection,
          },
        })
      ).status,
    ).toBe(200);
    const original = JSON.stringify(saved.read());
    const registerTool = jest.fn();
    const registrar = {
      context: { teamId: team, userId: '64b000000000000000000005' },
      registerTool,
    } as unknown as ToolRegistrar;
    let detail: any;
    if (consumer === 'external') {
      const response = await call('/api/v2/saved-searches/' + savedId, {
        consumerRouter: externalSavedSearches,
        consumerMount: '/api/v2/saved-searches',
      });
      expect(response.status).toBe(200);
      detail = JSON.parse(response.text).data;
    } else {
      registerGetSavedSearch(registrar);
      const [, config, handler] = registerTool.mock.calls[0];
      detail = JSON.parse(
        (await handler(config.inputSchema.parse({ id: savedId }))).content[0]
          .text,
      );
    }
    expect(detail).toMatchObject({
      queryLanguage: 'spl',
      spl: preview.provenance,
    });
    const input = { ...detail, name: 'Copied original' };
    delete input.id;
    if (marker === 'language only') delete input.spl;
    if (marker !== 'echoed original' && marker !== 'language only')
      delete input.queryLanguage;
    if (marker === 'empty provenance') input.spl = {};
    if (marker === 'null provenance') input.spl = null;
    saved.create.mockClear();
    const update = jest
      .spyOn(SavedSearch, 'findOneAndUpdate')
      .mockResolvedValue(null);
    if (consumer === 'external') {
      const response = await call('/api/v2/saved-searches', {
        method: 'POST',
        role: 'analyst',
        body: input,
        consumerRouter: externalSavedSearches,
        consumerMount: '/api/v2/saved-searches',
      });
      expect(response.status).toBe(400);
      expect(response.text).toContain('SPL');
      expect(response.text).toContain('Search');
    } else {
      registerTool.mockClear();
      registerSaveSavedSearch(registrar);
      const [, config, handler] = registerTool.mock.calls[0];
      const response = await handler(config.inputSchema.parse(input));
      expect(response.isError).toBe(true);
      expect(response.content[0].text).toContain('SPL');
      expect(response.content[0].text).toContain('Search');
    }
    expect(saved.create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(JSON.stringify(saved.read())).toBe(original);
  },
);

it.each([
  ['external', 'sql'],
  ['external', 'lucene'],
  ['MCP', 'sql'],
  ['MCP', 'lucene'],
])(
  'preserves %s native creation with %s filters',
  async (consumer, whereLanguage) => {
    await saveFixtureMappings();
    const saved = savedFixture();
    const input = {
      name: 'Native control',
      sourceId,
      tags: ['native'],
      select: 'EventTime',
      where:
        whereLanguage === 'sql'
          ? 'NormalizedMessage = 1'
          : 'NormalizedMessage:1',
      whereLanguage,
    };
    if (consumer === 'external') {
      const response = await call('/api/v2/saved-searches', {
        method: 'POST',
        role: 'analyst',
        body: input,
        consumerRouter: externalSavedSearches,
        consumerMount: '/api/v2/saved-searches',
      });
      expect(response.status).toBe(200);
    } else {
      const registerTool = jest.fn();
      registerSaveSavedSearch({
        context: { teamId: team, userId: '64b000000000000000000005' },
        registerTool,
      } as unknown as ToolRegistrar);
      const [, config, handler] = registerTool.mock.calls[0];
      expect((await handler(config.inputSchema.parse(input))).isError).not.toBe(
        true,
      );
    }
    expect(saved.create).toHaveBeenCalledTimes(1);
    expect(saved.read()).toMatchObject({
      name: input.name,
      select: input.select,
      where: input.where,
      whereLanguage,
      tags: input.tags,
    });
    expect(saved.read()).not.toHaveProperty('spl');
  },
);

it.each(['detections', 'alerts'])(
  'explicitly refuses saved SPL through the %s preview route',
  async consumer => {
    await saveFixtureMappings();
    savedFixture();
    const preview = JSON.parse(
      (await call(previewUrl('index=my_firewall | stats count'))).text,
    );
    expect(
      (
        await call('/saved-search/spl', {
          method: 'POST',
          role: 'analyst',
          body: {
            name: 'SPL',
            tags: [],
            provenance: preview.provenance,
            inspection: preview.inspection,
          },
        })
      ).status,
    ).toBe(200);
    mockNativeQuery.mockClear();
    const result = await call(
      '/' + consumer + (consumer === 'alerts' ? '/preview/live' : '/preview'),
      {
        method: 'POST',
        role: 'analyst',
        consumerMount: '/' + consumer,
        consumerRouter: consumer === 'alerts' ? alerts : detections,
        body: {
          savedSearchId: savedId,
          detection: { threshold: 1, thresholdType: 'above', interval: '1m' },
          from: '2026-10-19T00:00:00.000Z',
          to: '2026-10-19T01:00:00.000Z',
        },
      },
    );
    expect(result.status).toBe(400);
    expect(JSON.parse(result.text).message).toContain(
      'SPL detection preview is unavailable',
    );
    expect(mockNativeQuery).not.toHaveBeenCalled();
  },
);
