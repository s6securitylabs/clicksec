import { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import mongoose from 'mongoose';

import { type IConnection } from '@/models/connection';
import {
  getClicksecManagedReadBinding,
  ManagedReadBindingError,
} from '@/services/clicksecManagedReadBinding';
import { resolveConnectionPassword } from '@/services/connectionCredentials';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';

jest.mock('@hyperdx/common-utils/dist/clickhouse/node', () => ({
  ClickhouseClient: jest.fn(),
}));
jest.mock('@hyperdx/node-opentelemetry', () => ({
  setTraceAttributes: jest.fn(),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('@/services/clicksecManagedReadBinding', () => ({
  ...jest.requireActual('@/services/clicksecManagedReadBinding'),
  getClicksecManagedReadBinding: jest.fn(),
}));
jest.mock('@/services/connectionCredentials', () => ({
  CONNECTION_CREDENTIAL_SELECT: '+password +passwordSecret +credentialRevision',
  resolveConnectionPassword: jest.fn(),
}));

jest.retryTimes(0);

const teamId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
const connectionId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439012');
const connection: IConnection = {
  _id: connectionId,
  id: connectionId.toString(),
  team: teamId,
  name: 'unit connection',
  host: 'http://clickhouse.example.test:8123',
  username: 'reader',
  password: 'legacy-unit-credential',
};
const binding = {
  teamId: teamId.toString(),
  connectionId: connectionId.toString(),
  database: 'managed_team_a',
  host: connection.host,
  username: 'operator-reader',
  password: 'operator-unit-credential',
};

describe('connection credential consumers', () => {
  const provider = new DefaultAlertProvider();
  let client: { query: jest.Mock; close: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(getClicksecManagedReadBinding)
      .mockReset()
      .mockResolvedValue(undefined);
    jest
      .mocked(resolveConnectionPassword)
      .mockReset()
      .mockResolvedValue('resolved-unit-credential');
    client = {
      query: jest.fn(async () => ({ json: async () => ({ data: [] }) })),
      close: jest.fn(async () => undefined),
    };
    jest
      .mocked(ClickhouseClient)
      .mockImplementation(() => client as unknown as ClickhouseClient);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('resolves the generic alert credential asynchronously instead of using the legacy value', async () => {
    await provider.getClickHouseClient(connection, 1234, ['default']);
    expect(resolveConnectionPassword).toHaveBeenCalledWith(
      teamId.toString(),
      connection,
    );
    expect(ClickhouseClient).toHaveBeenCalledWith(
      expect.objectContaining({
        password: 'resolved-unit-credential',
        requestTimeout: 1234,
        // Server-side deadline so ClickHouse stops work the client abandoned.
        queryTimeout: 2,
      }),
    );
  });

  it('does not fall back to a legacy alert password after an invalid managed secret reference', async () => {
    jest
      .mocked(resolveConnectionPassword)
      .mockRejectedValueOnce(new Error('ConnectionCredentialUnavailable'));
    await expect(
      provider.getClickHouseClient(connection, undefined, ['default']),
    ).rejects.toThrow('ConnectionCredentialUnavailable');
    expect(ClickhouseClient).not.toHaveBeenCalled();
  });

  it('uses the operator binding before any generic secret lookup', async () => {
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValueOnce(binding);
    jest
      .mocked(resolveConnectionPassword)
      .mockRejectedValue(new Error('generic lookup must not run'));
    await provider.getClickHouseClient(connection, undefined, [
      binding.database,
    ]);
    expect(resolveConnectionPassword).not.toHaveBeenCalled();
    expect(ClickhouseClient).toHaveBeenCalledWith(
      expect.objectContaining({
        password: binding.password,
        database: binding.database,
      }),
    );
  });

  it('refuses an unavailable operator binding before secret lookup', async () => {
    jest
      .mocked(getClicksecManagedReadBinding)
      .mockRejectedValueOnce(new ManagedReadBindingError());
    await expect(
      provider.getClickHouseClient(connection, undefined, [null]),
    ).rejects.toThrow('Managed ClickSec alert read unavailable');
    expect(resolveConnectionPassword).not.toHaveBeenCalled();
    expect(ClickhouseClient).not.toHaveBeenCalled();
  });

  it('preserves the operator database and connection guards before secret lookup', async () => {
    jest.mocked(getClicksecManagedReadBinding).mockResolvedValue(binding);
    await expect(
      provider.getClickHouseClient(connection, undefined, ['foreign_database']),
    ).rejects.toThrow('Managed ClickSec alert read unavailable');
    await expect(
      provider.getClickHouseClient(
        { ...connection, id: new mongoose.Types.ObjectId().toString() },
        undefined,
        [binding.database],
      ),
    ).rejects.toThrow('Managed ClickSec alert read unavailable');
    expect(resolveConnectionPassword).not.toHaveBeenCalled();
    expect(ClickhouseClient).not.toHaveBeenCalled();
  });
});
