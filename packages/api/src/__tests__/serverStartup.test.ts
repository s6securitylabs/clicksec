import http from 'node:http';

import gracefulShutdown from 'http-graceful-shutdown';

import * as config from '@/config';
import { isTeamExisting } from '@/controllers/team';
import { createPrivateOpampServer } from '@/fleet/connectionServer';
import { startArchiveExpiryWorker } from '@/governance/archiveExpiryRuntime';
import { startHotRetentionWorker } from '@/governance/hotRetentionRuntime';
import { startArchiveExportWorker } from '@/lake/archiveExportRuntime';
import { startProductionReplayWorker } from '@/lifecycle/productionReplayWorkerRuntime';
import { connectDB, mongooseConnection } from '@/models';
import Server from '@/server';
import logger from '@/utils/logger';

jest.retryTimes(0);
jest.mock('http-graceful-shutdown');
jest.mock('@/api-app', () => jest.fn());
jest.mock('@/opamp/app', () => jest.fn());
jest.mock('@/controllers/team', () => ({
  LOCAL_APP_TEAM: {},
  isTeamExisting: jest.fn(),
}));
jest.mock('@/setupDefaults', () => ({ setupTeamDefaults: jest.fn() }));
jest.mock('@/storage/channels/allTeams', () => ({
  convertStoredWebhooks: jest.fn(),
}));
jest.mock('@/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('@/config', () => ({
  __esModule: true,
  SESSION_SECRET_MISSING: false,
  KEEP_OLD_PASSWORD_HASHES: false,
  PORT: 0,
  OPAMP_PORT: 0,
  IS_CI: true,
  IS_DEV: false,
  IS_LOCAL_APP_MODE: false,
}));
jest.mock('@/fleet/connectionServer', () => ({
  createPrivateOpampServer: jest.fn(),
}));
jest.mock('@/pipelines/secrets', () => ({
  initializePipelineCryptoRuntime: jest.fn(),
}));
jest.mock('@/services/provisioning/managedProvisioningRuntime', () => ({
  initializeManagedProvisioningRuntime: jest.fn(),
}));
jest.mock('@/models', () => ({
  connectDB: jest.fn(),
  mongooseConnection: { close: jest.fn() },
}));
jest.mock('@/lifecycle/productionReplayWorkerRuntime', () => ({
  startProductionReplayWorker: jest.fn(() => jest.fn(async () => undefined)),
}));
jest.mock('@/lake/archiveExportRuntime', () => ({
  startArchiveExportWorker: jest.fn(() => jest.fn(async () => undefined)),
}));
jest.mock('@/governance/hotRetentionRuntime', () => ({
  startHotRetentionWorker: jest.fn(() => jest.fn()),
}));
jest.mock('@/governance/archiveExpiryRuntime', () => ({
  startArchiveExpiryWorker: jest.fn(() => jest.fn()),
}));

// No sockets are opened: only the production startup ordering is exercised.
const mockAppServer = http.createServer();
const mockOpampServer = http.createServer();
const workers = [
  startProductionReplayWorker,
  startArchiveExportWorker,
  startHotRetentionWorker,
  startArchiveExpiryWorker,
];

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(connectDB).mockReset();
  jest.mocked(mongooseConnection.close).mockReset();
  jest.mocked(mongooseConnection.close).mockResolvedValue(undefined);
  jest.spyOn(mockAppServer, 'listen').mockReturnValue(mockAppServer);
  jest.spyOn(mockOpampServer, 'listen').mockReturnValue(mockOpampServer);
  jest.spyOn(http, 'createServer').mockReturnValue(mockAppServer);
  jest.mocked(createPrivateOpampServer).mockResolvedValue(mockOpampServer);
});
afterEach(() => jest.restoreAllMocks());

it('awaits MongoDB before evaluating durable OpAMP policy or opening either listener', async () => {
  let connected!: () => void;
  const connection = new Promise<void>(resolve => {
    connected = resolve;
  });
  let connecting!: () => void;
  const entered = new Promise<void>(resolve => {
    connecting = resolve;
  });
  jest.mocked(connectDB).mockImplementationOnce(() => {
    connecting();
    return connection;
  });

  const startup = new Server().start();
  await entered;
  expect(connectDB).toHaveBeenCalledTimes(1);
  expect(http.createServer).not.toHaveBeenCalled();
  expect(createPrivateOpampServer).not.toHaveBeenCalled();
  expect(mockAppServer.listen).not.toHaveBeenCalled();
  expect(mockOpampServer.listen).not.toHaveBeenCalled();
  for (const worker of workers) expect(worker).not.toHaveBeenCalled();

  connected();
  await startup;
  expect(http.createServer).toHaveBeenCalledTimes(1);
  expect(createPrivateOpampServer).toHaveBeenCalledTimes(1);
  expect(mockAppServer.listen).toHaveBeenCalledTimes(1);
  expect(mockOpampServer.listen).toHaveBeenCalledTimes(1);
  expect(gracefulShutdown).toHaveBeenCalledTimes(2);
  for (const worker of workers) expect(worker).toHaveBeenCalledTimes(1);
});

it('warns an installation in use that has no session secret, and still starts', async () => {
  await new Server().start();
  expect(isTeamExisting).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();

  jest.replaceProperty(config, 'SESSION_SECRET_MISSING', true);
  jest.mocked(isTeamExisting).mockResolvedValue(true);
  await new Server().start();
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledWith(
    expect.stringContaining('EXPRESS_SESSION_SECRET'),
  );
  expect(mockAppServer.listen).toHaveBeenCalledTimes(2);
});

it('does not start a new installation without a session secret', async () => {
  jest.replaceProperty(config, 'SESSION_SECRET_MISSING', true);
  jest.mocked(isTeamExisting).mockResolvedValue(false);
  await expect(new Server().start()).rejects.toThrow('make_settings.py');
  expect(mongooseConnection.close).toHaveBeenCalledTimes(1);
  expect(mockAppServer.listen).not.toHaveBeenCalled();
  expect(mockOpampServer.listen).not.toHaveBeenCalled();
});

it('says once at start that passwords are kept in the older form', async () => {
  await new Server().start();
  expect(logger.warn).not.toHaveBeenCalled();

  jest.replaceProperty(config, 'KEEP_OLD_PASSWORD_HASHES', true);
  await new Server().start();
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('CLICKSEC_KEEP_OLD_PASSWORD_HASHES'),
  );
});

it('opens no listeners and starts no workers when MongoDB startup fails', async () => {
  const failure = new Error('Owned MongoDB connection unavailable');
  jest.mocked(connectDB).mockRejectedValueOnce(failure);

  await expect(new Server().start()).rejects.toBe(failure);
  expect(http.createServer).not.toHaveBeenCalled();
  expect(createPrivateOpampServer).not.toHaveBeenCalled();
  expect(mockAppServer.listen).not.toHaveBeenCalled();
  expect(mockOpampServer.listen).not.toHaveBeenCalled();
  expect(gracefulShutdown).not.toHaveBeenCalled();
  for (const worker of workers) expect(worker).not.toHaveBeenCalled();
});

it('awaits MongoDB cleanup when durable OpAMP admission fails before shutdown hooks exist', async () => {
  const failure = new Error(
    'Durable root rollover requires its exact version 2 policy',
  );
  jest.mocked(createPrivateOpampServer).mockRejectedValueOnce(failure);
  let closing!: () => void;
  const entered = new Promise<void>(resolve => {
    closing = resolve;
  });
  let closed!: () => void;
  jest.mocked(mongooseConnection.close).mockImplementationOnce(() => {
    closing();
    return new Promise<void>(resolve => {
      closed = resolve;
    });
  });
  const startup = new Server().start();
  const rejection = expect(startup).rejects.toBe(failure);
  await entered;
  expect(mongooseConnection.close).toHaveBeenCalledWith(false);
  expect(mockAppServer.listen).not.toHaveBeenCalled();
  expect(mockOpampServer.listen).not.toHaveBeenCalled();
  expect(gracefulShutdown).not.toHaveBeenCalled();
  for (const worker of workers) expect(worker).not.toHaveBeenCalled();
  closed();
  await rejection;
});

it('preserves the OpAMP admission error even if MongoDB cleanup fails', async () => {
  const failure = new Error(
    'Private OpAMP connection configuration unavailable',
  );
  jest.mocked(createPrivateOpampServer).mockRejectedValueOnce(failure);
  jest
    .mocked(mongooseConnection.close)
    .mockRejectedValueOnce(new Error('Owned cleanup failed'));
  await expect(new Server().start()).rejects.toBe(failure);
  expect(mongooseConnection.close).toHaveBeenCalledWith(false);
  expect(mockAppServer.listen).not.toHaveBeenCalled();
  expect(mockOpampServer.listen).not.toHaveBeenCalled();
  expect(gracefulShutdown).not.toHaveBeenCalled();
});
