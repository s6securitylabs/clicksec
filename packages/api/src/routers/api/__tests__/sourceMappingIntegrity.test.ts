import type { SourceFieldMappingRecord } from '@hyperdx/common-utils/dist/sourceFieldMappings';
import { SourceKind, TLogSource } from '@hyperdx/common-utils/dist/types';
import express, { Request, Response } from 'express';
import { IncomingMessage, ServerResponse } from 'http';
import { get, isEqual } from 'lodash';
import mongoose from 'mongoose';
import { Socket } from 'net';

import { isUserAuthenticated, validateUserAccessKey } from '@/middleware/auth';
import Connection from '@/models/connection';
import { LogSource, Source } from '@/models/source';
import User from '@/models/user';
import sources from '@/routers/api/sources';
import { getClicksecManagedReadBinding } from '@/services/clicksecManagedReadBinding';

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
  }: {
    method?: string;
    role?: string;
    signedIn?: boolean;
    body?: unknown;
    selectedConnection?: string;
  } = {},
): Promise<{ status: number; text: string }> {
  const app = express();
  app.use((req, _res, next) => {
    req.isAuthenticated = (() => signedIn) as Request['isAuthenticated'];
    if (signedIn) req.user = new User({ team, role });
    req.body = body;
    next();
  });
  app.use('/sources', isUserAuthenticated, sources);
  app.use('/api/v2/sources', validateUserAccessKey, externalSources);
  app.use((_req, res) => res.status(404).json({ message: 'Not found' }));
  app.use(appErrorHandler);
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = path;
  req.headers = {
    'x-hyperdx-connection-id': selectedConnection,
    authorization: `Bearer ${signedIn ? 'fixture-access-key-' + role : 'invalid'}`,
  };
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

import * as users from '@/controllers/user';
import { authorizeTool } from '@/governance/toolAuthorization';
import { registerDescribeSource } from '@/mcp/tools/sources/describeSource';
import { registerSaveSource } from '@/mcp/tools/sources/saveSource';
import {
  extractSourceConfig,
  mcpSaveSourceSchema,
} from '@/mcp/tools/sources/schemas';
import { appErrorHandler } from '@/middleware/error';
import externalSources from '@/routers/external-api/v2/sources';
const mappings = {
  version: 1 as const,
  index: 'my_firewall',
  source: 'MyOrigin',
  sourcetype: 'MyFormat',
  _time: 'EventTime',
  _raw: {
    column: 'RetainedOriginal',
    retention: 'verbatim' as const,
    evidence: 'Operator synthetic declaration',
  },
};
const columns = [
  { name: 'MyOrigin', type: 'String' },
  { name: 'MyFormat', type: 'LowCardinality(String)' },
  { name: 'EventTime', type: "DateTime64(9, 'UTC')" },
  { name: 'RetainedOriginal', type: 'String' },
];
const record = (revision = 1) => ({
  revision,
  mappings: { ...mappings },
  boundTo: {
    connection,
    databaseName: 'my',
    tableName: 'custom_logs',
    timestampValueExpression: 'EventTime',
  },
});
function fixture(withMapping = true, withVersion = true) {
  let stored: any = new LogSource({
    ...source,
    _id: sourceId,
    team,
    ...(withMapping ? { fieldMappings: record() } : {}),
    ...(withVersion ? { __v: 0 } : {}),
  }).toObject();
  jest
    .spyOn(Source, 'findOne')
    .mockImplementation((async (f: any) =>
      String(f.team) === team && String(f._id) === String(stored._id)
        ? Source.hydrate(stored)
        : null) as any);
  jest
    .spyOn(Connection, 'exists')
    .mockResolvedValue({ _id: new mongoose.Types.ObjectId(connection) });
  jest.spyOn(Connection, 'findOne').mockReturnValue({
    select: () => ({
      exec: async () =>
        new Connection({
          _id: connection,
          team,
          name: 'Synthetic',
          host: 'http://example.test:8123',
        }),
    }),
  } as any);
  jest
    .spyOn(users, 'findUserByAccessKey')
    .mockImplementation(
      key =>
        Promise.resolve(
          key.startsWith('fixture-access-key-')
            ? new User({ team, role: key.slice('fixture-access-key-'.length) })
            : null,
        ) as unknown as ReturnType<typeof users.findUserByAccessKey>,
    );
  // These tests exercise real route validation, authorization, controllers and
  // Mongoose casting/middleware. Only storage operations are replaced. The
  // matcher covers these predicates; it does not emulate Mongo or prove durability.
  const plain = (value: unknown) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const matches = (filter: Record<string, any>) =>
    Object.entries(filter).every(([key, wanted]) => {
      const actual = get(stored, key);
      if (wanted && typeof wanted === 'object' && '$exists' in wanted)
        return (actual !== undefined) === wanted.$exists;
      if (wanted && typeof wanted === 'object' && '$ne' in wanted)
        return !isEqual(plain(actual), plain(wanted.$ne));
      return isEqual(plain(actual), plain(wanted));
    });
  type Write = 'replace' | 'update' | 'kind';
  const gates: Partial<Record<Write, () => Promise<void>>> = {};
  const pause = (kind: Write) => {
    let entered!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>(resolve => {
      entered = resolve;
    });
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    gates[kind] = async () => {
      delete gates[kind];
      entered();
      await released;
    };
    return { arrived, release };
  };
  const replace = jest
    .spyOn(LogSource.collection, 'findOneAndReplace')
    .mockImplementation((async (
      filter: any,
      replacement: any,
      opts: any,
      cb: any,
    ) => {
      await gates.replace?.();
      if (!matches(filter)) return cb(null, { value: null });
      stored = { ...replacement, _id: new mongoose.Types.ObjectId(sourceId) };
      cb(null, { value: stored });
    }) as any);
  const update = jest
    .spyOn(LogSource.collection, 'findOneAndUpdate')
    .mockImplementation((async (
      filter: any,
      change: any,
      opts: any,
      cb: any,
    ) => {
      await gates.update?.();
      if (!matches(filter)) return cb(null, { value: null });
      stored = { ...stored, ...change.$set };
      for (const [key, value] of Object.entries(change.$inc ?? {}))
        stored[key] = (stored[key] ?? 0) + Number(value);
      cb(null, { value: stored });
    }) as any);
  const kind = jest
    .spyOn(Source.collection, 'replaceOne')
    .mockImplementation((async (filter: any, replacement: any) => {
      await gates.kind?.();
      if (!matches(filter)) return { matchedCount: 0 };
      stored = replacement;
      return { matchedCount: 1 };
    }) as any);
  const create = jest
    .spyOn(LogSource.collection, 'insertOne')
    .mockImplementation(((doc: any, opts: any, cb: any) => {
      stored = doc;
      cb(null, { insertedId: doc._id });
    }) as any);
  mockNativeQuery.mockImplementation(async () => ({
    json: async () => ({ data: columns }),
  }));
  mockNativeClose.mockImplementation(async () => undefined);
  return { read: () => stored, replace, update, create, kind, pause };
}

describe('Mapping integrity through common source writes', () => {
  it.each(['/sources', '/api/v2/sources'])(
    '%s preserves current mappings on a stale ordinary edit',
    async path => {
      const f = fixture();
      const stale = JSON.parse(
        JSON.stringify(LogSource.hydrate(f.read()).toJSON({ getters: true })),
      );
      const fresh = { ...mappings, source: 'NewOrigin' };
      expect(
        (
          await call(`/sources/${sourceId}/field-mappings`, {
            method: 'PUT',
            role: 'operator',
            body: { expectedRevision: 1, mappings: fresh },
          })
        ).status,
      ).toBe(200);
      const current = structuredClone(f.read().fieldMappings);
      expect(
        (
          await call(`${path}/${sourceId}`, {
            method: 'PUT',
            role: 'operator',
            body: { ...stale, name: 'Ordinary name edit' },
          })
        ).status,
      ).toBe(200);
      expect(f.read().name).toBe('Ordinary name edit');
      expect(f.read().fieldMappings).toEqual(current);
      expect(f.read().bodyExpression).toBe(source.bodyExpression);
      expect(f.read().defaultTableSelectExpression).toBe(
        source.defaultTableSelectExpression,
      );
    },
  );
  it.each(['/sources', '/api/v2/sources'])(
    '%s preserves omitted mapping metadata',
    async path => {
      const f = fixture();
      const saved = structuredClone(f.read().fieldMappings);
      expect(
        (
          await call(`${path}/${sourceId}`, {
            method: 'PUT',
            role: 'operator',
            body: { ...source, name: 'Rename' },
          })
        ).status,
      ).toBe(200);
      expect(f.read().name).toBe('Rename');
      expect(f.read().fieldMappings).toEqual(saved);
      expect(
        (await call(`/sources/${sourceId}/field-mappings?index=my_firewall`))
          .status,
      ).toBe(200);
    },
  );
  it('preserves mappings across the MCP describe/save configuration roundtrip', async () => {
    const f = fixture();
    const saved = structuredClone(f.read().fieldMappings);
    const config = extractSourceConfig(f.read());
    const parsed = mcpSaveSourceSchema.parse({
      ...config,
      name: 'MCP name edit',
    });
    let handler: any;
    const context: any = {
      teamId: team,
      userId: foreignTeam,
      role: 'operator',
    };
    registerSaveSource({
      context,
      registerTool: (name: any, _config: any, h: any) => {
        handler = authorizeTool(name, context, h);
      },
    } as any);
    expect((await handler(parsed)).isError).not.toBe(true);
    expect(f.read().name).toBe('MCP name edit');
    expect(f.read().fieldMappings).toEqual(saved);
    expect(
      (await call(`/sources/${sourceId}/field-mappings?index=my_firewall`))
        .status,
    ).toBe(200);
  });
});

it.each(['/sources', '/api/v2/sources'])(
  '%s refuses caller-owned revisions on create before inserting',
  async path => {
    const f = fixture(false);
    const injected = {
      ...record(987),
      boundTo: { ...record().boundTo, tableName: 'different_table' },
    };
    const result = await call(path, {
      method: 'POST',
      role: 'operator',
      body: { ...source, fieldMappings: injected },
    });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.text).message).toMatch(/mapping.*save/i);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.read().fieldMappings).toBeUndefined();
    // The same supported source can be created normally, then deliberately mapped.
    expect(
      (await call(path, { method: 'POST', role: 'operator', body: source }))
        .status,
    ).toBe(200);
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.read().fieldMappings).toBeUndefined();
  },
);

const mappingWrite = (expectedRevision = 1) =>
  call(`/sources/${sourceId}/field-mappings`, {
    method: 'PUT',
    role: 'operator',
    body: { expectedRevision, mappings },
  });
const genericWrite = (path = '/sources', extra: Record<string, unknown> = {}) =>
  call(`${path}/${sourceId}`, {
    method: 'PUT',
    role: 'operator',
    body: { ...source, name: 'Generic edit', ...extra },
  });

it.each(['/sources', '/api/v2/sources'])(
  '%s conflicts atomically when a mapping save wins during generic replacement',
  async path => {
    const f = fixture();
    const gate = f.pause('replace');
    const pending = genericWrite(path);
    await gate.arrived;
    let winner;
    try {
      expect((await mappingWrite()).status).toBe(200);
      winner = JSON.stringify(f.read());
    } finally {
      gate.release();
    }
    const loser = await pending;
    expect(loser.status).toBe(409);
    expect(JSON.parse(loser.text).message).toMatch(/reload/i);
    expect(JSON.stringify(f.read())).toBe(winner);
    expect(f.replace.mock.calls[0][0]).toMatchObject({
      __v: 0,
      team: new mongoose.Types.ObjectId(team),
    });
  },
);
it.each(['/sources', '/api/v2/sources'])(
  '%s makes an in-flight mapping save conflict after an ordinary edit',
  async path => {
    const f = fixture();
    const gate = f.pause('update');
    const pending = mappingWrite();
    await gate.arrived;
    let winner;
    try {
      expect((await genericWrite(path)).status).toBe(200);
      winner = JSON.stringify(f.read());
    } finally {
      gate.release();
    }
    expect((await pending).status).toBe(409);
    expect(JSON.stringify(f.read())).toBe(winner);
    expect(f.update.mock.calls[0][0]).toMatchObject({ __v: 0 });
    expect((await mappingWrite()).status).toBe(200);
    expect(f.read().name).toBe('Generic edit');
    expect(f.read().fieldMappings.revision).toBe(2);
  },
);
it('protects intentional kind changes from concurrent mapping saves', async () => {
  const f = fixture();
  const gate = f.pause('kind');
  const pending = genericWrite('/sources', {
    kind: SourceKind.Session,
    traceSourceId: foreignTeam,
  });
  await gate.arrived;
  let winner;
  try {
    expect((await mappingWrite()).status).toBe(200);
    winner = JSON.stringify(f.read());
  } finally {
    gate.release();
  }
  expect((await pending).status).toBe(409);
  expect(JSON.stringify(f.read())).toBe(winner);
  expect(f.kind.mock.calls[0][0]).toMatchObject({ __v: 0, kind: 'log' });
  expect(
    (
      await genericWrite('/sources', {
        kind: SourceKind.Session,
        traceSourceId: foreignTeam,
      })
    ).status,
  ).toBe(200);
  expect(f.read().kind).toBe('session');
  expect(f.read().fieldMappings).toBeUndefined();
  expect((await genericWrite()).status).toBe(200);
  expect(f.read().kind).toBe('log');
  expect(f.read().fieldMappings).toBeUndefined();
  expect((await mappingWrite(0)).status).toBe(200);
});
it('upgrades a versionless source atomically when generic and first mapping saves race', async () => {
  const f = fixture(false, false);
  const gate = f.pause('replace');
  const pending = genericWrite();
  await gate.arrived;
  try {
    expect((await mappingWrite(0)).status).toBe(200);
  } finally {
    gate.release();
  }
  expect((await pending).status).toBe(409);
  expect(f.read().fieldMappings.revision).toBe(1);
  expect(f.read().__v).toBe(1);
  expect(f.replace.mock.calls[0][0]).toMatchObject({ __v: { $exists: false } });
});
it('does not let concurrent generic saves restore an older source binding', async () => {
  const f = fixture();
  const gate = f.pause('replace');
  const pending = genericWrite();
  await gate.arrived;
  let winner;
  try {
    expect(
      (
        await genericWrite('/api/v2/sources', {
          from: { databaseName: 'my', tableName: 'new_logs' },
        })
      ).status,
    ).toBe(200);
    winner = JSON.stringify(f.read());
  } finally {
    gate.release();
  }
  expect((await pending).status).toBe(409);
  expect(JSON.stringify(f.read())).toBe(winner);
});

it.each([
  ['missing', 409, /operator.*configure/i],
  ['stale', 409, /reload.*save/i],
  ['upstream', 503, /check access.*retry/i],
] as const)(
  'returns safe native recovery guidance for %s mappings',
  async (scenario, status, guidance) => {
    const f = fixture(scenario !== 'missing');
    if (scenario === 'stale') f.read().from.tableName = 'changed';
    if (scenario === 'upstream')
      mockNativeQuery.mockRejectedValue(new Error('private upstream detail'));
    const response = await call(
      `/sources/${sourceId}/field-mappings?index=my_firewall`,
    );
    expect(response.status).toBe(status);
    expect(JSON.parse(response.text).message).toMatch(guidance);
    expect(response.text).not.toContain('private upstream detail');
  },
);
it('returns actionable native guidance when a mapping write loses the storage-version race', async () => {
  const f = fixture();
  const gate = f.pause('update');
  const pending = mappingWrite();
  await gate.arrived;
  try {
    expect((await genericWrite()).status).toBe(200);
  } finally {
    gate.release();
  }
  const result = await pending;
  expect(result.status).toBe(409);
  expect(JSON.parse(result.text).message).toMatch(/reload before saving/i);
});
it('returns an actionable MCP conflict without losing the winning mappings', async () => {
  const f = fixture();
  const config = extractSourceConfig(f.read());
  let handler: any;
  const context: any = { teamId: team, userId: foreignTeam, role: 'operator' };
  registerSaveSource({
    context,
    registerTool: (name: any, _config: any, h: any) => {
      handler = authorizeTool(name, context, h);
    },
  } as any);
  const gate = f.pause('replace');
  const pending = handler(
    mcpSaveSourceSchema.parse({ ...config, name: 'MCP race' }),
  );
  await gate.arrived;
  let winner;
  try {
    expect((await mappingWrite()).status).toBe(200);
    winner = JSON.stringify(f.read());
  } finally {
    gate.release();
  }
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toMatch(/reload before saving/i);
  expect(JSON.stringify(f.read())).toBe(winner);
});

it.each(['/sources', '/api/v2/sources'])(
  '%s ignores supplied mapping revisions and bindings during generic updates',
  async path => {
    const f = fixture();
    const saved = structuredClone(f.read().fieldMappings);
    const forged = {
      ...record(987),
      boundTo: {
        ...record().boundTo,
        connection: foreignTeam,
        tableName: 'foreign_logs',
      },
      mappings: { ...mappings, source: 'ForgedOrigin' },
    };
    expect(
      (
        await genericWrite(path, {
          fieldMappings: forged,
          team: foreignTeam,
          __v: 987,
        })
      ).status,
    ).toBe(200);
    expect(f.read().fieldMappings).toEqual(saved);
    expect(String(f.read().team)).toBe(team);
    expect(f.read().__v).toBe(1);
    expect(
      (await call(`/sources/${sourceId}/field-mappings?index=my_firewall`))
        .status,
    ).toBe(200);
    delete f.read().fieldMappings;
    expect((await genericWrite(path, { fieldMappings: forged })).status).toBe(
      200,
    );
    expect(f.read().fieldMappings).toBeUndefined();
    expect(
      (await call(`/sources/${sourceId}/field-mappings?index=my_firewall`))
        .status,
    ).toBe(409);
  },
);
it.each(['table', 'database', 'connection', 'time'])(
  'requires explicit remapping after a generic %s binding edit',
  async binding => {
    const f = fixture();
    const saved = structuredClone(f.read().fieldMappings);
    const edit =
      binding === 'table'
        ? { from: { ...source.from, tableName: 'new_logs' } }
        : binding === 'database'
          ? { from: { ...source.from, databaseName: 'new_db' } }
          : binding === 'connection'
            ? { connection: foreignTeam }
            : { timestampValueExpression: 'NewTime' };
    expect((await genericWrite('/sources', edit)).status).toBe(200);
    expect(f.read().fieldMappings).toEqual(saved);
    const stale = await call(
      `/sources/${sourceId}/field-mappings?index=my_firewall`,
    );
    expect(stale.status).toBe(409);
    expect(stale.text).toMatch(/reload.*save/i);
    expect(mockNativeQuery).not.toHaveBeenCalled();
    const next = {
      ...mappings,
      _time: binding === 'time' ? 'NewTime' : 'EventTime',
    };
    expect(
      (
        await call(`/sources/${sourceId}/field-mappings`, {
          method: 'PUT',
          role: 'operator',
          body: { expectedRevision: 1, mappings: next },
        })
      ).status,
    ).toBe(200);
    expect(f.read().fieldMappings.revision).toBe(2);
    expect(f.read().fieldMappings.boundTo).toMatchObject({
      connection: String(f.read().connection),
      databaseName: f.read().from.databaseName,
      tableName: f.read().from.tableName,
      timestampValueExpression: f.read().timestampValueExpression,
    });
    mockNativeQuery.mockResolvedValue({
      json: async () => ({
        data: columns.map(c =>
          c.name === 'EventTime' ? { ...c, name: next._time } : c,
        ),
      }),
    });
    expect(
      (await call(`/sources/${sourceId}/field-mappings?index=my_firewall`))
        .status,
    ).toBe(200);
  },
);
it.each(['/sources', '/api/v2/sources'])(
  '%s keeps auth, read roles, tenant and connection refusals atomic',
  async path => {
    const f = fixture();
    const before = JSON.stringify(f.read());
    for (const role of ['viewer', 'analyst'])
      for (const method of ['PUT', 'POST']) {
        expect(
          (
            await call(method === 'PUT' ? `${path}/${sourceId}` : path, {
              method,
              role,
              body: source,
            })
          ).status,
        ).toBe(403);
      }
    expect(
      (
        await call(`${path}/${sourceId}`, {
          method: 'PUT',
          signedIn: false,
          role: 'operator',
          body: source,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(`${path}/${foreignTeam}`, {
          method: 'PUT',
          role: 'operator',
          body: source,
        })
      ).status,
    ).toBe(404);
    jest.mocked(Connection.exists).mockResolvedValue(null);
    expect((await genericWrite(path)).status).toBe(400);
    expect(JSON.stringify(f.read())).toBe(before);
    expect(f.replace).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.kind).not.toHaveBeenCalled();
  },
);
it.each(['/sources', '/api/v2/sources'])(
  '%s retains installation write refusal and exact-read resolution refusal',
  async path => {
    const f = fixture();
    const before = JSON.stringify(f.read());
    process.env.CLICKSEC_SUPPORTED_PROFILE = 'single-node';
    expect((await genericWrite(path)).status).toBe(403);
    expect(f.replace).not.toHaveBeenCalled();
    expect(JSON.stringify(f.read())).toBe(before);
    delete process.env.CLICKSEC_SUPPORTED_PROFILE;
    expect(
      (
        await genericWrite(path, {
          from: {
            databaseName: 'my',
            tableName: 'otel_logs',
            clicksecExactRead: 'event-id-v1',
            clicksecTeamId: foreignTeam,
          },
        })
      ).status,
    ).toBe(200);
    expect(f.read().from.clicksecTeamId).toBe(team);
    expect(
      (await call(`/sources/${sourceId}/field-mappings?index=my_firewall`))
        .status,
    ).toBe(403);
    expect((await mappingWrite()).status).toBe(403);
    expect(mockNativeQuery).not.toHaveBeenCalled();
  },
);
it('rejects an in-flight mapping after a kind roundtrip even when the binding returns to its starting value', async () => {
  const f = fixture(false);
  const gate = f.pause('update');
  const pending = mappingWrite(0);
  await gate.arrived;
  try {
    expect(
      (
        await genericWrite('/sources', {
          kind: SourceKind.Session,
          traceSourceId: sourceId,
        })
      ).status,
    ).toBe(200);
    expect((await genericWrite()).status).toBe(200);
  } finally {
    gate.release();
  }
  expect((await pending).status).toBe(409);
  expect(f.read().fieldMappings).toBeUndefined();
  expect((await mappingWrite(0)).status).toBe(200);
});
it('preserves stored timestamps and source identity through a kind change', async () => {
  const f = fixture();
  const createdAt = new Date('2026-01-01T00:00:00Z');
  f.read().createdAt = createdAt;
  expect(
    (
      await genericWrite('/api/v2/sources', {
        kind: SourceKind.Session,
        traceSourceId: sourceId,
        team: foreignTeam,
      })
    ).status,
  ).toBe(200);
  expect(f.read().createdAt).toEqual(createdAt);
  expect(String(f.read().team)).toBe(team);
  expect(String(f.read()._id)).toBe(sourceId);
  expect(f.read().connection).toBeInstanceOf(mongoose.Types.ObjectId);
});
it.each(['viewer', 'analyst'])(
  'refuses the %s MCP save role without changing mappings',
  async role => {
    const f = fixture();
    const before = JSON.stringify(f.read());
    let handler: any;
    const context: any = { teamId: team, userId: foreignTeam, role };
    registerSaveSource({
      context,
      registerTool: (name: any, _config: any, h: any) => {
        handler = authorizeTool(name, context, h);
      },
    } as any);
    const result = await handler(
      mcpSaveSourceSchema.parse({
        ...extractSourceConfig(f.read()),
        name: 'Disallowed',
      }),
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(f.read())).toBe(before);
    expect(f.replace).not.toHaveBeenCalled();
  },
);

it('keeps server mappings through actual authorized MCP describe and save handlers', async () => {
  const f = fixture();
  const saved = structuredClone(f.read().fieldMappings);
  mockNativeQuery.mockResolvedValue({
    json: async () => ({
      data: columns.map(c =>
        c.name === 'MyFormat' ? { ...c, type: 'String' } : c,
      ),
    }),
  });
  const handlers: Record<string, any> = {};
  const context: any = { teamId: team, userId: foreignTeam, role: 'operator' };
  const registrar: any = {
    context,
    registerTool: (name: any, _config: any, h: any) => {
      handlers[name] = authorizeTool(name, context, h);
    },
  };
  registerDescribeSource(registrar);
  registerSaveSource(registrar);
  const described = await handlers.clickstack_describe_source({ sourceId });
  expect(described.isError).not.toBe(true);
  const config = JSON.parse(described.content[0].text).source.config;
  expect(config.id).toBe(sourceId);
  const result = await handlers.clickstack_save_source(
    mcpSaveSourceSchema.parse({
      ...config,
      name: 'Actual MCP roundtrip',
      fieldMappings: record(987),
    }),
  );
  expect(result.isError).not.toBe(true);
  expect(f.read().name).toBe('Actual MCP roundtrip');
  expect(f.read().fieldMappings).toEqual(saved);
  expect(
    (await call(`/sources/${sourceId}/field-mappings?index=my_firewall`))
      .status,
  ).toBe(200);
});
it('allows normal MCP creation without importing caller mapping metadata', async () => {
  const f = fixture(false);
  let handler: any;
  const context: any = { teamId: team, userId: foreignTeam, role: 'operator' };
  registerSaveSource({
    context,
    registerTool: (name: any, _config: any, h: any) => {
      handler = authorizeTool(name, context, h);
    },
  } as any);
  const { id: _id, ...config } = extractSourceConfig(f.read());
  const result = await handler(
    mcpSaveSourceSchema.parse({
      ...config,
      name: 'MCP create',
      fieldMappings: record(987),
    }),
  );
  expect(result.isError).not.toBe(true);
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.read().fieldMappings).toBeUndefined();
});

it.each([
  'tableName',
  'databaseName',
  'connection',
  'timestampValueExpression',
])(
  'refuses a browser draft whose expected %s changed before the save reached the server',
  async key => {
    const f = fixture();
    const before = structuredClone(f.read().fieldMappings);
    const expectedBinding = { ...record().boundTo, [key]: 'old_binding' };
    const result = await call(`/sources/${sourceId}/field-mappings`, {
      method: 'PUT',
      role: 'operator',
      body: { expectedRevision: 1, expectedBinding, mappings },
    });
    expect(result.status).toBe(409);
    expect(JSON.parse(result.text).message).toMatch(/binding changed.*reload/i);
    expect(f.update).not.toHaveBeenCalled();
    expect(f.read().fieldMappings).toEqual(before);
  },
);

it('saves a browser draft with the reviewed current binding and still resolves its server-owned revision', async () => {
  const f = fixture();
  const result = await call(`/sources/${sourceId}/field-mappings`, {
    method: 'PUT',
    role: 'operator',
    body: { expectedRevision: 1, expectedBinding: record().boundTo, mappings },
  });
  expect(result.status).toBe(200);
  expect(f.read().fieldMappings).toEqual(record(2));
  const resolved = await call(
    `/sources/${sourceId}/field-mappings?index=my_firewall`,
  );
  expect(resolved.status).toBe(200);
  expect(JSON.parse(resolved.text)).toMatchObject({
    status: 'resolved',
    revision: 2,
  });
});

// Bridge only the browser HTTP transport to the real socket-free native chain.
// The mapping client, route schemas, auth/role middleware, error middleware,
// controllers and collection predicates all run; persistence remains a fixture.
jest.mock('../../../../../app/src/api', () => ({
  hdxServer: (path: string, options: any = {}) => ({
    json: async () => {
      const query = options.searchParams
        ? `?${new URLSearchParams(options.searchParams)}`
        : '';
      const response = await call(`/${path}${query}`, {
        method: options.method ?? 'GET',
        role: 'operator',
        body: options.json,
      });
      if (response.status >= 400)
        throw {
          response: {
            status: response.status,
            clone: () => ({ json: async () => JSON.parse(response.text) }),
          },
        };
      return JSON.parse(response.text);
    },
  }),
}));

// Load the real browser client at runtime: a static import would pull the app
// sources into the API's type check, which has its own root and settings. The
// app checks the client's own types; this names only the parts used below.
const { saveFieldMappings, resolveFieldMappings, sourceWriteError } =
  jest.requireActual<{
    saveFieldMappings(
      sourceId: string,
      expectedRevision: number,
      mappings: SourceFieldMappingRecord['mappings'],
      expectedBinding: SourceFieldMappingRecord['boundTo'],
    ): Promise<SourceFieldMappingRecord>;
    resolveFieldMappings(
      sourceId: string,
      index: string,
    ): Promise<
      SourceFieldMappingRecord & { status: 'resolved'; sourceId: string }
    >;
    sourceWriteError(error: unknown): Promise<string>;
  }>('../../../../../app/src/sourceFieldMappings');
const { hdxServer } = jest.requireMock<{
  hdxServer(path: string): { json<T>(): Promise<T> };
}>('../../../../../app/src/api');

it('roundtrips the browser mapping client through actual native middleware, including conflict recovery', async () => {
  const f = fixture(false);
  jest
    .spyOn(Source, 'find')
    .mockImplementation((async (filter: any) =>
      String(filter.team) === team ? [Source.hydrate(f.read())] : []) as any);
  const saved = await saveFieldMappings(
    sourceId,
    0,
    record().mappings,
    record().boundTo,
  );
  expect(saved).toEqual(record());
  const reloaded = await hdxServer('sources').json<TLogSource[]>();
  expect(reloaded[0].fieldMappings).toEqual(saved);
  expect(await resolveFieldMappings(sourceId, 'my_firewall')).toMatchObject({
    status: 'resolved',
    revision: 1,
  });
  const winner = await saveFieldMappings(
    sourceId,
    1,
    { ...saved.mappings, source: 'MyFormat' },
    saved.boundTo,
  );
  let conflict: unknown;
  try {
    await saveFieldMappings(sourceId, 1, saved.mappings, saved.boundTo);
  } catch (error) {
    conflict = error;
  }
  expect(conflict).toBeDefined();
  expect(await sourceWriteError(conflict)).toMatch(/reload before saving/);
  expect(f.read().fieldMappings).toEqual(winner);
});
