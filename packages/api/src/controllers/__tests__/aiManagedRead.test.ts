const mockClickhouseClient = jest.fn().mockImplementation(options => ({
  options,
}));
const mockGetTableMetadata = jest.fn();
const mockGetAllFields = jest.fn();
const mockGetKeyValues = jest.fn();
const mockGetMetadata = jest.fn(() => ({
  getTableMetadata: mockGetTableMetadata,
  getAllFields: mockGetAllFields,
  getKeyValues: mockGetKeyValues,
}));
const mockMetadataResolutionAdd = jest.fn();

jest.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: jest.fn(),
}));

jest.mock('@ai-sdk/openai', () => ({
  createOpenAI: jest.fn(),
}));

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: mockClickhouseClient,
}));

jest.mock('@hyperdx/common-utils/dist/core/metadata', () => ({
  getMetadata: mockGetMetadata,
}));

jest.mock('@/config', () => ({}));

jest.mock('@/controllers/connection', () => ({
  getConnectionById: jest.fn(),
}));

jest.mock('@/services/clicksecManagedReadBinding', () => ({
  getClicksecManagedReadBinding: jest.fn(),
  ManagedReadBindingError: class ManagedReadBindingError extends Error {},
}));

jest.mock('@/utils/instrumentation', () => ({
  getCounter: () => ({ add: mockMetadataResolutionAdd }),
  setBusinessContext: jest.fn(),
}));

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

import { SourceKind } from '@hyperdx/common-utils/dist/types';
import mongoose from 'mongoose';

import { getAIMetadata } from '@/controllers/ai';
import { getConnectionById } from '@/controllers/connection';
import { LogSource } from '@/models/source';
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
const makeSource = ({
  connection = connectionId,
  database = binding.database,
}: {
  connection?: string;
  database?: string;
} = {}) =>
  LogSource.hydrate({
    _id: '507f1f77bcf86cd799439013',
    team: teamId,
    kind: SourceKind.Log,
    name: 'AI metadata source',
    connection,
    from: { databaseName: database, tableName: 'otel_logs' },
    timestampValueExpression: 'Timestamp',
    bodyExpression: 'Body',
  });

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(undefined);
  jest.mocked(getConnectionById).mockResolvedValue(storedConnection);
  mockGetTableMetadata.mockResolvedValue({ primary_key: 'Timestamp' });
  mockGetAllFields.mockResolvedValue([
    { path: ['Timestamp'], type: 'DateTime64(3)' },
    { path: ['Body'], type: 'String' },
  ]);
  mockGetKeyValues.mockResolvedValue([]);
});

it('uses only the server-owned binding for managed AI metadata', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  const source = makeSource();

  const result = await getAIMetadata(source);

  expect(result.allFields).toHaveLength(2);
  expect(getClicksecManagedReadBinding).toHaveBeenCalledTimes(1);
  expect(getClicksecManagedReadBinding).toHaveBeenCalledWith(teamId);
  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, false);
  expect(mockClickhouseClient).toHaveBeenCalledWith({
    host: binding.host,
    username: binding.username,
    password: binding.password,
    database: binding.database,
  });
  expect(mockGetTableMetadata).toHaveBeenCalledWith({
    databaseName: binding.database,
    tableName: 'otel_logs',
    connectionId,
  });
  expect(mockMetadataResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'query_succeeded',
  });
});

it.each([
  ['an unbound Connection', { connection: '507f1f77bcf86cd799439099' }],
  ['an unverified database', { database: 'historical_unverified' }],
])('quarantines %s before loading a credential', async (_label, overrides) => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);

  await expect(getAIMetadata(makeSource(overrides))).rejects.toMatchObject({
    name: 'AI metadata Source is outside the managed ClickSec read',
    statusCode: 403,
  });
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
  expect(mockGetMetadata).not.toHaveBeenCalled();
  expect(mockMetadataResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'source_quarantined',
  });
});

it('fails closed before credential access when the binding is unavailable', async () => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockRejectedValue(new ManagedReadBindingError());

  await expect(getAIMetadata(makeSource())).rejects.toMatchObject({
    name: 'Managed ClickSec AI metadata read unavailable',
    statusCode: 503,
  });
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
  expect(mockMetadataResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'binding_unavailable',
  });
});

it('rethrows an unexpected binding failure', async () => {
  jest
    .mocked(getClicksecManagedReadBinding)
    .mockRejectedValue(new Error('unexpected'));

  await expect(getAIMetadata(makeSource())).rejects.toThrow('unexpected');
  expect(getConnectionById).not.toHaveBeenCalled();
  expect(mockClickhouseClient).not.toHaveBeenCalled();
});

it('fails closed when the bound Connection was deleted', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  jest.mocked(getConnectionById).mockResolvedValue(null);

  await expect(getAIMetadata(makeSource())).rejects.toMatchObject({
    name: 'Invalid connection',
    statusCode: 500,
  });
  expect(mockClickhouseClient).not.toHaveBeenCalled();
  expect(mockMetadataResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'connection_unavailable',
  });
});

it('records metadata query failure without converting it to success', async () => {
  jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  mockGetAllFields.mockRejectedValue(new Error('query failed'));

  await expect(getAIMetadata(makeSource())).rejects.toThrow('query failed');
  expect(mockMetadataResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'query_failed',
  });
  expect(mockMetadataResolutionAdd).not.toHaveBeenCalledWith(1, {
    outcome: 'query_succeeded',
  });
});

it('keeps generic credential behavior when managed mode is unset', async () => {
  await getAIMetadata(makeSource());

  expect(getConnectionById).toHaveBeenCalledWith(teamId, connectionId, true);
  expect(mockClickhouseClient).toHaveBeenCalledWith({
    host: storedConnection.host,
    username: storedConnection.username,
    password: storedConnection.password,
  });
  expect(mockMetadataResolutionAdd).toHaveBeenCalledWith(1, {
    outcome: 'query_succeeded',
  });
});
