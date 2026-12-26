import http from 'node:http';
import type { AddressInfo } from 'node:net';

import gracefulShutdown from 'http-graceful-shutdown';

import apiApp from '@/api-app';
import Server, { WORKER_DRAIN_TIMEOUT_MS } from '@/server';

jest.retryTimes(0);
jest.mock('http-graceful-shutdown');
jest.mock('@/api-app', () => jest.fn());
jest.mock('@/opamp/app', () => jest.fn());
jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  PORT: 0,
  OPAMP_PORT: 0,
  IS_CI: true,
  IS_LOCAL_APP_MODE: false,
}));
jest.mock('@/fleet/connectionServer', () => ({
  createPrivateOpampServer: (app: http.RequestListener) =>
    jest
      .requireActual<typeof import('node:http')>('node:http')
      .createServer(app),
}));
jest.mock('@/pipelines/secrets', () => ({
  initializePipelineCryptoRuntime: jest.fn(),
}));
jest.mock('@/services/provisioning/managedProvisioningRuntime', () => ({
  initializeManagedProvisioningRuntime: jest.fn(),
}));
jest.mock('@/storage/channels/allTeams', () => ({
  convertStoredWebhooks: jest.fn(),
}));
jest.mock('@/models', () => ({
  connectDB: jest.fn(),
  mongooseConnection: { close: () => mockClose() },
}));
jest.mock('@/lifecycle/productionReplayWorkerRuntime', () => ({
  startProductionReplayWorker: () => mockStopReplay,
}));
jest.mock('@/lake/archiveExportRuntime', () => ({
  startArchiveExportWorker: () => mockStopArchive,
}));
jest.mock('@/governance/hotRetentionRuntime', () => ({
  startHotRetentionWorker: () => mockStopHot,
}));
jest.mock('@/governance/archiveExpiryRuntime', () => ({
  startArchiveExpiryWorker: () => mockStopExpiry,
}));
const mockStopReplay = jest.fn(async () => undefined);
const mockStopArchive = jest.fn(async () => undefined);
const mockStopHot = jest.fn(async () => undefined);
const mockStopExpiry = jest.fn(async () => undefined);
const mockClose = jest.fn(async () => undefined);
afterEach(async () => {
  await Promise.all(
    jest.mocked(gracefulShutdown).mock.calls.map(
      ([server]) =>
        new Promise<void>(resolve => {
          server.close(() => resolve());
        }),
    ),
  );
  jest.clearAllMocks();
});
const listening = (server: http.Server) =>
  server.listening
    ? Promise.resolve()
    : new Promise<void>(resolve => server.once('listening', () => resolve()));
const close = (server: http.Server) =>
  new Promise<void>(resolve => server.close(() => resolve()));

it('keeps the owning Server when the shutdown library invokes its options callback', async () => {
  await new Server().start();
  const calls = jest.mocked(gracefulShutdown).mock.calls;
  expect(calls).toHaveLength(2);
  await Promise.all(calls.map(([server]) => listening(server)));
  await Promise.all(calls.map(([server]) => close(server)));
  // The maintained library invokes options.onShutdown(signal), so its receiver
  // is the options object rather than the Server that owns worker leases.
  for (const [, options] of calls) {
    await expect(options?.onShutdown?.('SIGTERM')).resolves.toBeUndefined();
  }
  // Both handlers share one cleanup run.
  expect(mockStopReplay).toHaveBeenCalledTimes(1);
  expect(mockStopArchive).toHaveBeenCalledTimes(1);
  expect(mockStopHot).toHaveBeenCalledTimes(1);
  expect(mockStopExpiry).toHaveBeenCalledTimes(1);
  expect(mockClose).toHaveBeenCalledTimes(1);
});

it('keeps MongoDB and workers open until in-flight API requests finish', async () => {
  await new Server().start();
  const calls = jest.mocked(gracefulShutdown).mock.calls;
  const [[apiServer], [opampServer, opampOptions]] = calls;
  await Promise.all([listening(apiServer), listening(opampServer)]);
  // The mocked API app never answers, so this request stays in flight.
  const handled = new Promise<http.ServerResponse>(resolve =>
    jest.mocked(apiApp).mockImplementationOnce((_req, res) => resolve(res)),
  );
  const { port } = apiServer.address() as AddressInfo;
  const request = http.get({ port, host: '127.0.0.1', agent: false });
  request.on('error', () => undefined);
  const response = await handled;
  // SIGTERM: both libraries stop accepting, and OpAMP drains first.
  apiServer.close();
  opampServer.close();
  let settled = false;
  const shutdown = opampOptions!.onShutdown!('SIGTERM').then(() => {
    settled = true;
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(apiServer.listening).toBe(false);
  expect(settled).toBe(false);
  expect(mockClose).not.toHaveBeenCalled();
  expect(mockStopReplay).not.toHaveBeenCalled();
  response.end();
  await shutdown;
  expect(mockClose).toHaveBeenCalledTimes(1);
  expect(mockStopReplay).toHaveBeenCalledTimes(1);
});

it('waits for an in-flight worker job before closing MongoDB', async () => {
  let finishJob!: () => void;
  mockStopArchive.mockImplementationOnce(
    () =>
      new Promise<undefined>(resolve => {
        finishJob = () => resolve(undefined);
      }),
  );
  await new Server().start();
  const calls = jest.mocked(gracefulShutdown).mock.calls;
  await Promise.all(calls.map(([server]) => listening(server)));
  await Promise.all(calls.map(([server]) => close(server)));
  const shutdown = calls[0][1]!.onShutdown!('SIGTERM');
  await new Promise(resolve => setImmediate(resolve));
  expect(mockClose).not.toHaveBeenCalled();
  finishJob();
  await shutdown;
  expect(mockClose).toHaveBeenCalledTimes(1);
});

it('closes MongoDB after the drain deadline when a worker job is stuck', async () => {
  mockStopArchive.mockImplementationOnce(() => new Promise(() => undefined));
  await new Server().start();
  const calls = jest.mocked(gracefulShutdown).mock.calls;
  await Promise.all(calls.map(([server]) => listening(server)));
  await Promise.all(calls.map(([server]) => close(server)));
  jest.useFakeTimers();
  try {
    const shutdown = calls[0][1]!.onShutdown!('SIGTERM');
    await jest.advanceTimersByTimeAsync(WORKER_DRAIN_TIMEOUT_MS);
    await shutdown;
    expect(mockClose).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
