const mockClickhouseQuery = jest.fn();
const mockClickhouseClient = jest.fn().mockImplementation(options => ({
  options,
  query: mockClickhouseQuery,
}));
const mockGetSource = jest.fn();
const mockEvidenceResolutionAdd = jest.fn();

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: mockClickhouseClient,
}));

jest.mock('@/controllers/connection', () => ({
  getConnectionById: jest.fn(),
}));

jest.mock('@/storage/sources', () => ({ getSource: mockGetSource }));

jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(),
  ManagedReadBindingError: class ManagedReadBindingError extends Error {},
}));

jest.mock('@/utils/instrumentation', () => ({
  getCounter: () => ({ add: mockEvidenceResolutionAdd }),
}));

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn() },
}));

import mongoose from 'mongoose';

import { makeClickHouseEvidenceResolver } from '@/controllers/caseEvidenceResolver';
import { getConnectionById } from '@/controllers/connection';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';

const teamId = new mongoose.Types.ObjectId().toString();
const connectionId = new mongoose.Types.ObjectId().toString();
const sourceId = new mongoose.Types.ObjectId().toString();
const secondSourceId = new mongoose.Types.ObjectId().toString();
const foreignSourceId = new mongoose.Types.ObjectId().toString();
const binding = {
  teamId,
  connectionId,
  database: 'clicksec_team_a',
  host: 'http://127.0.0.1:8123',
  username: 'reader_a',
  password: 'server-secret',
};
const storedConnection = {
  _id: new mongoose.Types.ObjectId(connectionId),
  id: connectionId,
  team: teamId,
  name: 'Client editable',
  host: 'http://127.0.0.1:1',
  username: 'default',
  password: 'client-secret',
};
const source = {
  connection: new mongoose.Types.ObjectId(connectionId),
  from: {
    databaseName: binding.database,
    tableName: 'otel_logs',
    clicksecExactRead: 'event-id-v1',
  },
};

const sourceResults = new Map<
  string,
  {
    connection: mongoose.Types.ObjectId;
    from: {
      databaseName: string;
      tableName: string;
      clicksecExactRead?: string;
    };
  } | null
>();

beforeEach(() => {
  jest.clearAllMocks();
  sourceResults.clear();
  sourceResults.set(sourceId, source);
  sourceResults.set(secondSourceId, source);
  sourceResults.set(foreignSourceId, null);
  mockGetSource.mockImplementation(
    async (_team: string, id: string) => sourceResults.get(id) ?? null,
  );
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(undefined);
  jest.mocked(getConnectionById).mockResolvedValue(storedConnection);
  mockClickhouseQuery.mockResolvedValue({
    json: () =>
      Promise.resolve({
        data: [
          {
            __clicksec_event_id: 'event-a',
            __clicksec_identity_version: 'clicksec.event-id.v1',
            Body: 'owner-a',
          },
        ],
      }),
  });
});

it('uses one server-owned binding snapshot for managed evidence queries', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  const found = await makeClickHouseEvidenceResolver(teamId)([
    { sourceId, eventId: 'event-a' },
    { sourceId: secondSourceId, eventId: 'event-a' },
  ]);

  expect(found.get(`${sourceId}::event-a`)).toMatchObject({ Body: 'owner-a' });
  expect(found.get(`${secondSourceId}::event-a`)).toMatchObject({
    Body: 'owner-a',
  });
  expect(getClicksecManagedReadBinding).toHaveBeenCalledTimes(1);
  expect(getClicksecManagedReadBinding).toHaveBeenCalledWith(teamId);
  expect(mockGetSource).toHaveBeenCalledWith(teamId, sourceId);
  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, false);
  expect(mockClickhouseClient).toHaveBeenCalledTimes(2);
  expect(mockClickhouseClient).toHaveBeenCalledWith({
    host: binding.host,
    username: binding.username,
    password: binding.password,
    database: binding.database,
  });
  expect(mockEvidenceResolutionAdd).toHaveBeenCalledTimes(2);
  expect(mockEvidenceResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'query_succeeded',
  });
});

it.each([
  [
    'an unbound Connection',
    new mongoose.Types.ObjectId().toString(),
    binding.database,
  ],
  ['an unverified database', connectionId, 'historical_unverified'],
])(
  'quarantines %s before loading a credential',
  async (_label, connection, database) => {
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
    sourceResults.set(sourceId, {
      connection: new mongoose.Types.ObjectId(connection),
      from: { databaseName: database, tableName: 'otel_logs' },
    });

    const found = await makeClickHouseEvidenceResolver(teamId)([
      { sourceId, eventId: 'event-a' },
    ]);

    expect(found.size).toBe(0);
    expect(getConnectionById).not.toHaveBeenCalled();
    expect(mockClickhouseClient).not.toHaveBeenCalled();
    expect(mockEvidenceResolutionAdd).toHaveBeenCalledWith(1, {
      outcome: 'source_quarantined',
    });
  },
);

it('fails closed before Source lookup when the private binding is unavailable', async () => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockRejectedValue(new ManagedReadBindingError());

  const found = await makeClickHouseEvidenceResolver(teamId)([
    { sourceId, eventId: 'event-a' },
  ]);

  expect(found.size).toBe(0);
  expect(mockGetSource).not.toHaveBeenCalled();
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
  expect(mockEvidenceResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'binding_unavailable',
  });
});

it('withholds a matching content hash if the pinned identity version has changed', async () => {
  mockClickhouseQuery.mockResolvedValue({
    json: async () => ({
      data: [
        {
          __clicksec_event_id: 'event-a',
          __clicksec_identity_version: 'clicksec.event-id.v1',
          __clicksec_canonical_hash: 'same-content',
        },
      ],
    }),
  });
  const reference = {
    sourceId,
    eventId: 'event-a',
    contentHash: 'same-content',
    identityVersion: 'clicksec.transport-id.v0',
  };
  const found = await makeClickHouseEvidenceResolver(teamId)([reference]);
  expect(found.has(`${sourceId}::event-a`)).toBe(false);
  expect(found.failures?.get(`${sourceId}::event-a`)).toBe('ambiguous');
});

it('never substitutes a hot row for a pinned archive reference', async () => {
  const result = await makeClickHouseEvidenceResolver(teamId)([
    {
      sourceId,
      eventId: 'event-a',
      archive: {
        pipelineId: sourceId,
        manifestId: 'pinned-manifest',
        signal: 'logs',
      },
    },
  ]);
  expect(result.size).toBe(0);
  expect(result.failures?.get(`${sourceId}::event-a`)).toBe('unavailable');
  expect(mockClickhouseQuery).not.toHaveBeenCalled();
});

it('rethrows an unexpected binding failure', async () => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockRejectedValue(new Error('unexpected'));

  await expect(
    makeClickHouseEvidenceResolver(teamId)([{ sourceId, eventId: 'event-a' }]),
  ).rejects.toThrow('unexpected');
  expect(mockGetSource).not.toHaveBeenCalled();
  expect(getConnectionById).not.toHaveBeenCalled();
});

it('renders evidence unavailable when the bound Connection was deleted', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  jest.mocked(getConnectionById).mockResolvedValue(null);

  const found = await makeClickHouseEvidenceResolver(teamId)([
    { sourceId, eventId: 'event-a' },
  ]);

  expect(found.size).toBe(0);
  expect(mockClickhouseClient).not.toHaveBeenCalled();
  expect(mockEvidenceResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'connection_unavailable',
  });
});

it('renders a failed storage query unavailable and records the failure', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  mockClickhouseQuery.mockRejectedValue(new Error('query failed'));

  const found = await makeClickHouseEvidenceResolver(teamId)([
    { sourceId, eventId: 'event-a' },
  ]);

  expect(found.size).toBe(0);
  expect(mockEvidenceResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'query_failed',
  });
});

it('does not resolve a reference through another team Source', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  const found = await makeClickHouseEvidenceResolver(teamId)([
    { sourceId: foreignSourceId, eventId: 'event-b' },
  ]);

  expect(found.size).toBe(0);
  expect(mockGetSource).toHaveBeenCalledWith(teamId, foreignSourceId);
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
  expect(mockEvidenceResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'source_unavailable',
  });
});

it('keeps generic credential behavior when managed mode is unset', async () => {
  const found = await makeClickHouseEvidenceResolver(teamId)([
    { sourceId, eventId: 'event-a' },
  ]);

  expect(found.get(`${sourceId}::event-a`)).toMatchObject({ Body: 'owner-a' });
  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, true);
  expect(mockClickhouseClient).toHaveBeenCalledWith({
    host: storedConnection.host,
    username: storedConnection.username,
    password: storedConnection.password,
  });
});

it('limits logical IDs after the admitted tenant-bound exact read', async () => {
  sourceResults.set(sourceId, {
    ...source,
    from: { ...source.from, clicksecExactRead: 'event-id-v1' },
  });
  mockClickhouseQuery.mockResolvedValue({
    json: async () => ({
      data: [
        {
          __clicksec_event_id: 'event-a',
          __clicksec_identity_version: 'clicksec.event-id.v1',
          Body: 'a',
        },
        {
          __clicksec_event_id: 'event-b',
          __clicksec_identity_version: 'clicksec.event-id.v1',
          Body: 'b',
        },
      ],
    }),
  });
  const found = await makeClickHouseEvidenceResolver(teamId)([
    { sourceId, eventId: 'event-a' },
    { sourceId, eventId: 'event-a' },
    { sourceId, eventId: 'event-b' },
  ]);
  expect(found.size).toBe(2);
  const query = mockClickhouseQuery.mock.calls[0][0];
  expect(query.query).toContain(
    'LIMIT 1 BY __clicksec_team_id, __clicksec_event_id',
  );
  expect(query.query).toContain(`__clicksec_team_id = '${teamId}'`);
  expect(query.query).toContain('uniqExact');
  expect(query.query_params.eventIds).toEqual(['event-a', 'event-b']);
});

it.each([
  ['connection refused', 'unavailable'],
  ['ClickSec exact-read collision: conflicting canonical content', 'ambiguous'],
])('retains the truthful typed outcome for %s', async (message, reason) => {
  mockClickhouseQuery.mockRejectedValue(new Error(message));
  const found = await makeClickHouseEvidenceResolver(teamId)([
    { sourceId, eventId: 'event-a' },
  ]);
  expect(found.failures?.get(`${sourceId}::event-a`)).toBe(reason);
});
