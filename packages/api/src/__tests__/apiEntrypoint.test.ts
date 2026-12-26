jest.retryTimes(0);

const mockStart = jest.fn();
jest.mock('@/server', () =>
  jest.fn().mockImplementation(() => ({ start: mockStart })),
);
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn() },
}));
jest.mock('@/config', () => ({ IS_DEV: false }));

const flush = () => new Promise(resolve => setImmediate(resolve));

afterEach(() => {
  jest.restoreAllMocks();
  process.removeAllListeners('uncaughtException');
  process.removeAllListeners('unhandledRejection');
});

it('exits nonzero when startup fails so the restart policy can recover it', async () => {
  const exit = jest
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
  mockStart.mockRejectedValueOnce(new Error('ClickHouse not ready'));
  jest.isolateModules(() => {
    jest.requireActual('@/index');
  });
  await flush();
  expect(exit).toHaveBeenCalledWith(1);
});

it('stays up when startup succeeds', async () => {
  const exit = jest
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never);
  mockStart.mockResolvedValueOnce(undefined);
  jest.isolateModules(() => {
    jest.requireActual('@/index');
  });
  await flush();
  expect(exit).not.toHaveBeenCalled();
});
