import { startArchiveExportWorker } from '@/lake/archiveExportRuntime';
import { runArchiveExportWorkerOnce } from '@/lake/archiveExportWorker';

jest.mock('@/lake/archiveExportWorker', () => ({
  runArchiveExportWorkerOnce: jest.fn(async () => false),
}));
jest.mock('@/lake/lakeUser', () => ({
  exportUserTooWeak: jest.fn(async () => false),
}));
jest.mock('@/lake/productionLakeReader', () => ({
  productionLakeConfigurationFromEnvironment: () => ({
    clickhouseUrl: 'synthetic',
    storageEndpoint: 'synthetic',
    storageBucket: 'synthetic',
    storageAccessKey: 'synthetic',
    storageSecretKey: 'synthetic',
  }),
}));
jest.retryTimes(0);
const enabled = process.env.CLICKSEC_ARCHIVE_WORKER_ENABLED;
const previousCohortConfiguration = process.env.CLICKSEC_ARCHIVE_COHORT_SECRET;
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});
afterEach(() => {
  jest.useRealTimers();
  if (enabled === undefined)
    Reflect.deleteProperty(process.env, 'CLICKSEC_ARCHIVE_WORKER_ENABLED');
  else process.env.CLICKSEC_ARCHIVE_WORKER_ENABLED = enabled;
  if (previousCohortConfiguration === undefined)
    Reflect.deleteProperty(process.env, 'CLICKSEC_ARCHIVE_COHORT_SECRET');
  else process.env.CLICKSEC_ARCHIVE_COHORT_SECRET = previousCohortConfiguration;
});

it('does nothing when the export worker is disabled', async () => {
  process.env.CLICKSEC_ARCHIVE_WORKER_ENABLED = 'false';
  const stop = startArchiveExportWorker();
  expect(runArchiveExportWorkerOnce).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
  await expect(stop()).resolves.toBeUndefined();
});

it('stops polling at shutdown', async () => {
  process.env.CLICKSEC_ARCHIVE_WORKER_ENABLED = 'true';
  process.env.CLICKSEC_ARCHIVE_COHORT_SECRET = 's'.repeat(32);
  const stop = startArchiveExportWorker();
  expect(runArchiveExportWorkerOnce).toHaveBeenCalledTimes(1);
  await stop();
  jest.advanceTimersByTime(5000);
  expect(runArchiveExportWorkerOnce).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

it('resolves stop only after the in-flight export finishes', async () => {
  process.env.CLICKSEC_ARCHIVE_WORKER_ENABLED = 'true';
  process.env.CLICKSEC_ARCHIVE_COHORT_SECRET = 's'.repeat(32);
  let finish!: (value: boolean) => void;
  jest.mocked(runArchiveExportWorkerOnce).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const stop = startArchiveExportWorker();
  let stopped = false;
  const stopping = stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(stopped).toBe(false);
  finish(true);
  await stopping;
  expect(stopped).toBe(true);
});
