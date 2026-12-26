import { productionReplayEnabled } from '@/lifecycle/productionReplayRuntime';
import { runProductionReplayWorkerOnce } from '@/lifecycle/productionReplayWorker';
import { startProductionReplayWorker } from '@/lifecycle/productionReplayWorkerRuntime';

jest.retryTimes(0);
jest.mock('@/lifecycle/productionReplayRuntime', () => ({
  productionReplayEnabled: jest.fn(() => true),
  createConfiguredProductionReplayDependencies: jest.fn(),
}));
jest.mock('@/lifecycle/productionReplayWorker', () => ({
  MongoProductionReplayWorkerStore: jest.fn(),
  runProductionReplayWorkerOnce: jest.fn(async () => false),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn() },
}));

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});
afterEach(() => jest.useRealTimers());

it('does nothing when replay is disabled', async () => {
  jest.mocked(productionReplayEnabled).mockReturnValueOnce(false);
  const stop = startProductionReplayWorker();
  jest.advanceTimersByTime(5000);
  await stop();
  expect(runProductionReplayWorkerOnce).not.toHaveBeenCalled();
});

it('runs one chunk at a time and resolves stop only after it finishes', async () => {
  let finish!: (claimed: boolean) => void;
  jest.mocked(runProductionReplayWorkerOnce).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const stop = startProductionReplayWorker();
  jest.advanceTimersByTime(5000);
  expect(runProductionReplayWorkerOnce).toHaveBeenCalledTimes(1);
  let stopped = false;
  const stopping = stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  expect(stopped).toBe(false);
  finish(true);
  await stopping;
  jest.advanceTimersByTime(5000);
  expect(runProductionReplayWorkerOnce).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});
