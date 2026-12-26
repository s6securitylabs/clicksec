const mockClickhouseClient = jest.fn().mockImplementation(options => ({
  options,
}));

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: mockClickhouseClient,
}));

jest.mock('@/controllers/connection', () => ({
  getConnectionById: jest.fn(),
}));

jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(),
  ManagedReadBindingError: class ManagedReadBindingError extends Error {},
}));

import mongoose from 'mongoose';

import { getConnectionById } from '@/controllers/connection';
import {
  type ExternalApiClickhouseClientResolution,
  resolveExternalApiClickhouseClient,
} from '@/routers/external-api/v2/utils/clickhouseClient';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';

const teamId = '507f1f77bcf86cd799439011';
const connectionId = '507f1f77bcf86cd799439012';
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

function expectError(
  result: ExternalApiClickhouseClientResolution,
  code:
    | 'MANAGED_READ_UNAVAILABLE'
    | 'UNBOUND_CONNECTION'
    | 'SOURCE_DATABASE_MISMATCH'
    | 'CONNECTION_NOT_FOUND',
  status: 403 | 404 | 503,
) {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('expected a managed read error');
  expect(result).toMatchObject({ code, status });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(undefined);
  jest.mocked(getConnectionById).mockResolvedValue(storedConnection);
});

it('uses only the server-owned binding for a managed Source', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  const result = await resolveExternalApiClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: binding.database,
    requestTimeout: 1234,
  });

  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('expected a resolved client');
  expect(result.connection).toBe(storedConnection);
  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, false);
  expect(mockClickhouseClient).toHaveBeenCalledWith({
    host: binding.host,
    username: binding.username,
    password: binding.password,
    database: binding.database,
    requestTimeout: 1234,
  });
});

it('rejects an unbound Connection before loading client-owned credentials', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  const result = await resolveExternalApiClickhouseClient({
    teamId,
    connectionId: '507f1f77bcf86cd799439099',
    sourceDatabase: binding.database,
  });

  expectError(result, 'UNBOUND_CONNECTION', 403);
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});

it.each(['historical_unverified', ''])(
  'quarantines a Source database of %j',
  async sourceDatabase => {
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

    const result = await resolveExternalApiClickhouseClient({
      teamId,
      connectionId,
      sourceDatabase,
    });

    expectError(result, 'SOURCE_DATABASE_MISMATCH', 403);
    expect(getConnectionById).not.toHaveBeenCalled();
    expect(mockClickhouseClient).not.toHaveBeenCalled();
  },
);

it('fails closed when the managed binding cannot be loaded', async () => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockRejectedValue(new ManagedReadBindingError());

  const result = await resolveExternalApiClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: binding.database,
  });

  expectError(result, 'MANAGED_READ_UNAVAILABLE', 503);
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});

it('rejects a missing team-owned Connection in managed mode', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  jest.mocked(getConnectionById).mockResolvedValue(null);

  const result = await resolveExternalApiClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: binding.database,
  });

  expectError(result, 'CONNECTION_NOT_FOUND', 404);
  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, false);
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});

it('preserves generic Connection behavior only when managed mode is unset', async () => {
  const result = await resolveExternalApiClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: 'client_database',
  });

  expect(result.ok).toBe(true);
  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, true);
  expect(mockClickhouseClient).toHaveBeenCalledWith({
    host: storedConnection.host,
    username: storedConnection.username,
    password: storedConnection.password,
  });
});

it('rethrows unexpected binding failures', async () => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockRejectedValue(new Error('unexpected'));

  await expect(
    resolveExternalApiClickhouseClient({
      teamId,
      connectionId,
      sourceDatabase: binding.database,
    }),
  ).rejects.toThrow('unexpected');
});
