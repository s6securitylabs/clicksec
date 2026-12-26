const mockClickhouseClient = jest.fn().mockImplementation(options => ({
  options,
}));

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: mockClickhouseClient,
}));

jest.mock('@/services/clicksecManagedReadBinding', () => {
  const actual = jest.requireActual('@/services/clicksecManagedReadBinding');
  return {
    ...actual,
    getClicksecManagedReadBinding: jest.fn(),
  };
});

import mongoose from 'mongoose';

import { IConnection } from '@/models/connection';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';

const teamId = new mongoose.Types.ObjectId();
const connectionId = new mongoose.Types.ObjectId();
const connection = {
  _id: connectionId,
  id: connectionId.toString(),
  team: teamId,
  name: 'Client-edited connection',
  host: 'http://127.0.0.1:1',
  username: 'client-user',
  password: 'client-password',
} as IConnection;
const binding = {
  teamId: teamId.toString(),
  connectionId: connectionId.toString(),
  database: 'managed_team_a',
  host: 'http://clickhouse.test:8123',
  username: 'managed-reader',
  password: 'managed-secret',
};

describe('managed ClickSec alert reads', () => {
  const provider = new DefaultAlertProvider();

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
  });

  it('uses only the managed reader and database for Source-backed alerts', async () => {
    await provider.getClickHouseClient(connection, 1_234, ['managed_team_a']);

    expect(getClicksecManagedReadBinding).toHaveBeenCalledWith(
      teamId.toString(),
    );
    expect(mockClickhouseClient).toHaveBeenCalledWith({
      host: binding.host,
      username: binding.username,
      password: binding.password,
      database: binding.database,
      application: expect.stringMatching(/^hyperdx-alerts/),
      requestTimeout: 1_234,
    });
  });

  it('allows an explicit Source-free raw SQL alert under the managed grant', async () => {
    await provider.getClickHouseClient(connection, undefined, [null]);

    expect(mockClickhouseClient).toHaveBeenCalledWith(
      expect.objectContaining({
        username: binding.username,
        database: binding.database,
      }),
    );
  });

  it.each([
    [[], 'missing database evidence'],
    [['foreign_team'], 'foreign Source database'],
    [[''], 'empty Source database'],
    [['managed_team_a', 'foreign_team'], 'mixed alert batch'],
  ])('refuses %s', async (sourceDatabases, _label) => {
    await expect(
      provider.getClickHouseClient(connection, undefined, sourceDatabases),
    ).rejects.toThrow('Managed ClickSec alert read unavailable');

    expect(mockClickhouseClient).not.toHaveBeenCalled();
  });

  it('does not collapse unexpected binding failures into a managed refusal', async () => {
    jest
      .mocked(getClicksecManagedReadBinding)
      .mockRejectedValueOnce(new TypeError('unexpected binding failure'));

    await expect(
      provider.getClickHouseClient(connection, undefined, [null]),
    ).rejects.toThrow('unexpected binding failure');

    expect(mockClickhouseClient).not.toHaveBeenCalled();
  });

  it('refuses a Connection outside the team binding', async () => {
    await expect(
      provider.getClickHouseClient(
        { ...connection, id: new mongoose.Types.ObjectId().toString() },
        undefined,
        [binding.database],
      ),
    ).rejects.toThrow('Managed ClickSec alert read unavailable');

    expect(mockClickhouseClient).not.toHaveBeenCalled();
  });

  it('fails closed when the private binding is unavailable', async () => {
    jest
      .mocked(getClicksecManagedReadBinding)
      .mockRejectedValueOnce(new ManagedReadBindingError());

    await expect(
      provider.getClickHouseClient(connection, undefined, [null]),
    ).rejects.toThrow('Managed ClickSec alert read unavailable');

    expect(mockClickhouseClient).not.toHaveBeenCalled();
  });

  it('preserves the fully-unset generic Connection path', async () => {
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValueOnce(undefined);

    await provider.getClickHouseClient(connection, 4_321, ['client_database']);

    expect(mockClickhouseClient).toHaveBeenCalledWith({
      host: connection.host,
      username: connection.username,
      password: connection.password,
      application: expect.stringMatching(/^hyperdx-alerts/),
      requestTimeout: 4_321,
      queryTimeout: 5,
    });
  });
});
