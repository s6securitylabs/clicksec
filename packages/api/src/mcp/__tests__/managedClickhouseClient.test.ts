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
import { getErrorCategory } from '@/mcp/utils/errors';
import {
  type ResolvedMcpClickhouseClient,
  resolveMcpClickhouseClient,
} from '@/mcp/utils/managedClickhouseClient';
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
  result: ResolvedMcpClickhouseClient,
  category: 'user' | 'server',
  message: RegExp,
) {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('expected an MCP error result');
  expect(result.error.content[0].text).toMatch(message);
  expect(getErrorCategory(result.error)).toBe(category);
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(undefined);
  jest.mocked(getConnectionById).mockResolvedValue(storedConnection);
});

it('uses the server-owned binding and never selects the stored password in managed mode', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  const result = await resolveMcpClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: binding.database,
    requestTimeout: 1234,
  });

  expect(result.ok).toBe(true);
  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, false);
  expect(mockClickhouseClient).toHaveBeenCalledWith({
    host: binding.host,
    username: binding.username,
    password: binding.password,
    database: binding.database,
    requestTimeout: 1234,
  });
});

it('rejects unbound connection IDs before loading a client-owned Connection', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  const result = await resolveMcpClickhouseClient({
    teamId,
    connectionId: '507f1f77bcf86cd799439099',
    sourceDatabase: null,
  });

  expectError(result, 'user', /not the managed ClickSec read/i);
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});

it('quarantines a Source whose database does not match the managed mapping', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  const result = await resolveMcpClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: 'historical_unverified',
  });

  expectError(result, 'user', /Source is not bound/i);
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});

it('quarantines a Source whose database is empty instead of treating it as raw SQL', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  const result = await resolveMcpClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: '',
  });

  expectError(result, 'user', /Source is not bound/i);
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});

it('fails closed when the managed binding cannot be loaded', async () => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockRejectedValue(new ManagedReadBindingError());

  const result = await resolveMcpClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: null,
  });

  expectError(result, 'server', /Managed ClickSec read unavailable/i);
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});

it('keeps explicit raw-SQL mode compatible with generic client-owned credentials', async () => {
  const result = await resolveMcpClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: null,
  });

  expect(result.ok).toBe(true);
  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, true);
  expect(mockClickhouseClient).toHaveBeenCalledWith({
    host: storedConnection.host,
    username: storedConnection.username,
    password: storedConnection.password,
  });
});

it('does not authorize a managed binding whose Connection is missing for the team', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  jest.mocked(getConnectionById).mockResolvedValue(null);

  const result = await resolveMcpClickhouseClient({
    teamId,
    connectionId,
    sourceDatabase: null,
  });

  expectError(result, 'user', /Connection not found/i);
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});
