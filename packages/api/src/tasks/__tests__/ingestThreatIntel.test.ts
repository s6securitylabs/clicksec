import { THREAT_INTEL } from '@/config';
import IngestThreatIntelTask from '@/tasks/ingestThreatIntel';
import { asTaskArgs, TaskName } from '@/tasks/types';
import { ListingTracker } from '@/threatIntel/listings';
import { ingestMisp } from '@/threatIntel/misp';
import {
  ensureIndicatorTable,
  indicatorClient,
  readIngestCursor,
  writeIngestCursor,
} from '@/threatIntel/storage';
import logger from '@/utils/logger';

jest.mock('@/config', () => ({
  THREAT_INTEL: {
    url: '',
    source: 'misp',
    window: '30d',
    pageSize: 1000,
    snapshotEvents: [],
  },
}));
jest.mock('@/threatIntel/listings', () => ({
  ListingTracker: { open: jest.fn() },
}));
jest.mock('@/threatIntel/misp', () => ({ ingestMisp: jest.fn() }));
jest.mock('@/threatIntel/storage', () => ({
  indicatorClient: jest.fn(),
  ensureIndicatorTable: jest.fn(),
  writeIndicators: jest.fn(),
  ensureIngestCursorTable: jest.fn(),
  ingestCursorScope: jest.fn(() => 'synthetic-scope'),
  readIngestCursor: jest.fn(async () => 1),
  writeIngestCursor: jest.fn(),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn() },
}));

it('registers the task and skips ingestion with an info log when URL is unset', async () => {
  expect(asTaskArgs({ _: ['ingest-threat-intel'] })).toEqual({
    taskName: TaskName.INGEST_THREAT_INTEL,
  });
  const task = new IngestThreatIntelTask({
    taskName: TaskName.INGEST_THREAT_INTEL,
  });
  expect(task.name()).toBe('ingest-threat-intel');
  await task.execute();
  expect(logger.info).toHaveBeenCalledWith(
    'MISP URL is unset; skipping threat intelligence ingestion',
  );
  expect(indicatorClient).not.toHaveBeenCalled();
  expect(ensureIndicatorTable).not.toHaveBeenCalled();
  expect(ingestMisp).not.toHaveBeenCalled();
});
it('logs only counters and closes the owned ClickHouse client', async () => {
  THREAT_INTEL.url = 'http://synthetic-misp.invalid';
  const close = jest.fn().mockResolvedValue(undefined);
  jest
    .mocked(indicatorClient)
    .mockReturnValue({ close } as unknown as ReturnType<
      typeof indicatorClient
    >);
  const stats = { pages: 2, examined: 3, inserted: 2, skipped: 1 };
  let bootstrapped = false;
  jest.mocked(ensureIndicatorTable).mockImplementation(async () => {
    bootstrapped = true;
  });
  jest.mocked(ingestMisp).mockImplementation(async () => {
    expect(bootstrapped).toBe(true);
    return stats;
  });
  try {
    await new IngestThreatIntelTask({
      taskName: TaskName.INGEST_THREAT_INTEL,
    }).execute();
    expect(logger.info).toHaveBeenLastCalledWith(
      { ...stats, startPage: 1, nextPage: 1, wrapped: false },
      'Threat intelligence ingestion completed',
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(ensureIndicatorTable).toHaveBeenCalledWith(
      jest.mocked(indicatorClient).mock.results[0].value,
    );
  } finally {
    THREAT_INTEL.url = '';
  }
});

it('does not contact MISP after bootstrap failure and closes the client', async () => {
  jest.clearAllMocks();
  THREAT_INTEL.url = 'http://synthetic-misp.invalid';
  const close = jest.fn().mockResolvedValue(undefined);
  jest
    .mocked(indicatorClient)
    .mockReturnValue({ close } as unknown as ReturnType<
      typeof indicatorClient
    >);
  jest
    .mocked(ensureIndicatorTable)
    .mockRejectedValueOnce(new Error('synthetic bootstrap failure'));
  try {
    await expect(
      new IngestThreatIntelTask({
        taskName: TaskName.INGEST_THREAT_INTEL,
      }).execute(),
    ).rejects.toThrow('synthetic bootstrap failure');
    expect(ingestMisp).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    THREAT_INTEL.url = '';
  }
});

describe('page cursor', () => {
  const useClient = () => {
    const close = jest.fn().mockResolvedValue(undefined);
    jest
      .mocked(indicatorClient)
      .mockReturnValue({ close } as unknown as ReturnType<
        typeof indicatorClient
      >);
    return close;
  };
  const execute = () =>
    new IngestThreatIntelTask({
      taskName: TaskName.INGEST_THREAT_INTEL,
    }).execute();
  beforeEach(() => {
    jest.clearAllMocks();
    THREAT_INTEL.url = 'http://synthetic-misp.invalid';
  });
  afterEach(() => {
    THREAT_INTEL.url = '';
  });

  it('continues from the saved page and saves where the run stopped', async () => {
    useClient();
    jest.mocked(readIngestCursor).mockResolvedValueOnce(502);
    jest
      .mocked(ingestMisp)
      .mockImplementation(async (_config, _write, options) => {
        expect(options?.startPage).toBe(502);
        options!.progress!.nextPage = 1003;
        return { pages: 501, examined: 501000, inserted: 1, skipped: 0 };
      });
    await execute();
    expect(writeIngestCursor).toHaveBeenCalledWith(
      expect.anything(),
      'synthetic-scope',
      1003,
    );
  });

  it('saves progress from a failed run, then reports the failure', async () => {
    const close = useClient();
    jest.mocked(readIngestCursor).mockResolvedValueOnce(10);
    jest
      .mocked(ingestMisp)
      .mockImplementation(async (_config, _write, options) => {
        options!.progress!.nextPage = 14;
        throw new Error('synthetic MISP failure');
      });
    await expect(execute()).rejects.toThrow('synthetic MISP failure');
    expect(writeIngestCursor).toHaveBeenCalledWith(
      expect.anything(),
      'synthetic-scope',
      14,
    );
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('starts at page 1 when the cursor cannot be read, and still ingests', async () => {
    useClient();
    jest
      .mocked(readIngestCursor)
      .mockRejectedValueOnce(new Error('synthetic read failure'));
    jest.mocked(ingestMisp).mockResolvedValue({
      pages: 1,
      examined: 0,
      inserted: 0,
      skipped: 0,
    });
    await execute();
    expect(jest.mocked(ingestMisp).mock.calls[0][2]?.startPage).toBe(1);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('does not fail a successful run when the cursor cannot be saved', async () => {
    useClient();
    jest.mocked(ingestMisp).mockResolvedValue({
      pages: 1,
      examined: 0,
      inserted: 0,
      skipped: 0,
    });
    jest
      .mocked(writeIngestCursor)
      .mockRejectedValueOnce(new Error('synthetic save failure'));
    await expect(execute()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('feed listings', () => {
  const stats = { pages: 1, examined: 0, inserted: 0, skipped: 0 };
  const execute = () =>
    new IngestThreatIntelTask({
      taskName: TaskName.INGEST_THREAT_INTEL,
    }).execute();
  beforeEach(() => {
    jest.clearAllMocks();
    THREAT_INTEL.url = 'http://synthetic-misp.invalid';
    THREAT_INTEL.snapshotEvents = ['101'];
    jest.mocked(indicatorClient).mockReturnValue({
      close: jest.fn(),
    } as unknown as ReturnType<typeof indicatorClient>);
  });
  afterEach(() => {
    THREAT_INTEL.url = '';
    THREAT_INTEL.snapshotEvents = [];
  });

  it('are not touched when no snapshot feed is named', async () => {
    THREAT_INTEL.snapshotEvents = [];
    jest.mocked(ingestMisp).mockResolvedValue(stats);
    await execute();
    expect(ListingTracker.open).not.toHaveBeenCalled();
  });

  it('do not stop the import when they are unavailable', async () => {
    jest
      .mocked(ListingTracker.open)
      .mockRejectedValueOnce(new Error('synthetic listing failure'));
    jest.mocked(ingestMisp).mockResolvedValue(stats);
    await expect(execute()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('abandon the pass when a page could not be recorded', async () => {
    const tracker = {
      now: Date.now,
      start: jest.fn(),
      abandon: jest.fn(),
      record: jest.fn().mockRejectedValue(new Error('synthetic write failure')),
      complete: jest.fn(),
      restoreOutranked: jest.fn(),
      finish: jest.fn(),
    };
    jest
      .mocked(ListingTracker.open)
      .mockResolvedValueOnce(tracker as unknown as ListingTracker);
    jest.mocked(ingestMisp).mockImplementation(async (_config, write) => {
      await write([]);
      return stats;
    });
    await expect(execute()).resolves.toBeUndefined();
    expect(tracker.abandon).toHaveBeenCalledTimes(1);
    expect(tracker.finish).toHaveBeenCalledWith('finished', 1);
  });
});
