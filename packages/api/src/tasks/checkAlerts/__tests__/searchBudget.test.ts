import { ClickHouseError } from '@clickhouse/client-common';

import { isQueryTimeoutError } from '@/tasks/checkAlerts/errors';
import {
  AlertBudgetClickhouseClient,
  readAlertBudget,
} from '@/tasks/checkAlerts/searchBudget';

const native = jest.fn();
class Probe extends AlertBudgetClickhouseClient {
  constructor() {
    super({});
    this.client = { query: native, close: jest.fn() } as any;
  }
}
beforeEach(() => {
  native.mockReset();
  native.mockResolvedValue({ json: async () => ({ data: [] }) });
});
it('has finite validated defaults and refuses invalid configuration', () => {
  expect(readAlertBudget({})).toEqual({
    rows: 1000000,
    bytes: 536870912,
    seconds: 10,
    threads: 2,
    concurrency: 4,
    catchUpConcurrency: 1,
  });
  for (const value of ['0', '-1', 'NaN', 'Infinity', '1.5', ''])
    expect(() => readAlertBudget({ ALERT_SEARCH_MAX_ROWS: value })).toThrow();
});
it('owns settings at the native boundary even with skip/settings overrides', async () => {
  const c = new Probe();
  await c.query({
    query: 'SELECT 1',
    shouldSkipApplySettings: true,
    clickhouse_settings: {
      max_rows_to_read: '0',
      max_bytes_to_read: '0',
      max_execution_time: 0,
      max_threads: 99,
      read_overflow_mode: 'break',
    },
  });
  expect(native.mock.calls[0][0].clickhouse_settings).toMatchObject({
    max_rows_to_read: '1000000',
    max_bytes_to_read: '536870912',
    max_execution_time: 10,
    max_threads: 2,
    read_overflow_mode: 'throw',
    timeout_overflow_mode: 'throw',
  });
});
it.each([
  'SELECT 1 SETTINGS max_rows_to_read=0',
  'SELECT * FROM (SELECT 1 SeTtInGs /* gap */ max_execution_time=0)',
  'SELECT 1 SETTINGS `max_threads`=99',
  'SELECT 1 SETTINGS "max_bytes_to_read"=0',
  "SELECT 1 SETTINGS short_circuit_function_evaluation='enable', max_threads=99",
  "SELECT 1 SETTINGS read_overflow_mode='break'",
  'SELECT * FROM numbers(10 SETTINGS max_threads=99)',
])('refuses SQL settings overrides: %s', async query => {
  await expect(new Probe().query({ query })).rejects.toThrow(
    'Alert search budget',
  );
  expect(native).not.toHaveBeenCalled();
});
it.each([
  "SELECT 'SETTINGS max_threads=0'",
  'SELECT 1 /* SETTINGS max_threads=0 */',
  "SELECT 1 SETTINGS short_circuit_function_evaluation='enable'",
  'SELECT $$SETTINGS max_threads=0$$',
])('admits compatible SQL: %s', async query => {
  await new Probe().query({ query });
  expect(native).toHaveBeenCalledTimes(1);
});
it('does not retry a readonly budget rejection without limits', async () => {
  native.mockRejectedValue(
    Object.assign(new Error('max_rows_to_read readonly'), { type: 'READONLY' }),
  );
  await expect(new Probe().query({ query: 'SELECT 1' })).rejects.toThrow(
    'readonly',
  );
  expect(native).toHaveBeenCalledTimes(1);
});
describe('more queries than places', () => {
  /** Queries that only finish when the test says so. */
  const running: { query: string; finish: () => void }[] = [];
  const ask = (query: string, abort_signal?: AbortSignal) =>
    new Probe().query({ query, abort_signal });
  const settle = () => jest.advanceTimersByTimeAsync(0);
  const finishAll = async () => {
    while (running.length) {
      running.shift()?.finish();
      await settle();
    }
  };

  beforeEach(() => {
    jest.useFakeTimers();
    native.mockImplementation(
      ({ query }) =>
        new Promise(resolve => {
          running.push({ query, finish: () => resolve({}) });
        }),
    );
  });
  afterEach(async () => {
    await finishAll();
    jest.useRealTimers();
  });

  it('lets a query wait for a free place, in the order they came', async () => {
    const all = [1, 2, 3, 4, 5, 6].map(n => ask(`SELECT ${n}`));
    await settle();
    expect(native).toHaveBeenCalledTimes(4);

    running.shift()?.finish();
    // Comes in just as a place is free, but two others were first.
    all.push(ask('SELECT 7'));
    await settle();
    expect(running.map(r => r.query)).toEqual([
      'SELECT 2',
      'SELECT 3',
      'SELECT 4',
      'SELECT 5',
    ]);

    await finishAll();
    await Promise.all(all);
    expect(native.mock.calls.map(([call]) => call.query)).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map(n => `SELECT ${n}`),
    );
  });

  it('gives up after the time that a query may take, and leaves the line', async () => {
    const all = [1, 2, 3, 4].map(n => ask(`SELECT ${n}`));
    const late = expect(ask('SELECT 5')).rejects.toThrow(
      'no free place within 11s and did not start',
    );
    await jest.advanceTimersByTimeAsync(10_999);
    all.push(ask('SELECT 6'));
    await jest.advanceTimersByTimeAsync(1);
    await late;

    await finishAll();
    await Promise.all(all);
    expect(native.mock.calls.map(([call]) => call.query)).not.toContain(
      'SELECT 5',
    );
    // All four places are free again, and not more than four.
    all.push(...[7, 8, 9, 10, 11].map(n => ask(`SELECT ${n}`)));
    await settle();
    expect(running).toHaveLength(4);
  });

  it('counts the time in the queue towards the time of the query', async () => {
    const all = [1, 2, 3, 4].map(n => ask(`SELECT ${n}`));
    const late = expect(ask('SELECT 5')).rejects.toThrow(
      'waited 9s for a free place and could not finish in the rest of its 11s',
    );
    await jest.advanceTimersByTimeAsync(9_000);
    native.mockImplementation(
      ({ abort_signal }) =>
        new Promise((_, reject) =>
          abort_signal.addEventListener('abort', () =>
            reject(new Error('The user aborted a request.')),
          ),
        ),
    );
    running.shift()?.finish();
    await jest.advanceTimersByTimeAsync(1_999);
    expect(native).toHaveBeenCalledTimes(5);
    await jest.advanceTimersByTimeAsync(1);
    await late;
    await finishAll();
    await Promise.all(all);
  });

  it('stops waiting when the search is stopped', async () => {
    const all = [1, 2, 3, 4].map(n => ask(`SELECT ${n}`));
    const stop = new AbortController();
    const stopped = ask('SELECT 5', stop.signal).catch(error => error);
    all.push(ask('SELECT 6'));
    await settle();
    stop.abort();
    expect(isQueryTimeoutError(await stopped)).toBe(true);
    expect(
      isQueryTimeoutError(
        await ask('SELECT 7', stop.signal).catch(error => error),
      ),
    ).toBe(true);

    await finishAll();
    await Promise.all(all);
    expect(native.mock.calls.map(([call]) => call.query)).toEqual([
      'SELECT 1',
      'SELECT 2',
      'SELECT 3',
      'SELECT 4',
      'SELECT 6',
    ]);
  });
});

it.each([
  'SELECT 1 SETTINGS max_rows_to_read_leaf=0',
  'SELECT 1 SETTINGS max_concurrent_queries_for_user=0',
  "SELECT 1 SETTINGS short_circuit_function_evaluation='enable' + 0",
  'SELECT 1 SETTINGS /* nested /* comment */ x */ "max_threads"=10',
  "SELECT 1 SETTINGS short_circuit_function_evaluation='enable' UNION ALL SELECT 1 SETTINGS max_threads=99",
  'SELECT 1 SETTINGS max_execution_time_leaf=0',
])('rejects alternate budget escapes: %s', async query => {
  await expect(new Probe().query({ query })).rejects.toThrow(
    'Alert search budget',
  );
  expect(native).not.toHaveBeenCalled();
});
it('releases shared admission on native failure', async () => {
  native.mockRejectedValueOnce(new Error('failure'));
  await expect(new Probe().query({ query: 'SELECT 1' })).rejects.toThrow(
    'failure',
  );
  await new Probe().query({ query: 'SELECT 1' });
});
it('retains native concurrency until buffered response is complete', async () => {
  await new Probe().query({ query: 'SELECT 1' });
  expect(native.mock.calls[0][0].clickhouse_settings).toMatchObject({
    wait_end_of_query: 1,
    timeout_before_checking_execution_speed: 0,
  });
});
it('sends the server a per-user limit only when one is configured', async () => {
  // The server counts every query this user runs, so sending the worker's own
  // limit gets checks refused whenever a dashboard is open at the same time.
  await new Probe().query({ query: 'SELECT 1' });
  expect(native.mock.calls[0][0].clickhouse_settings).not.toHaveProperty(
    'max_concurrent_queries_for_user',
  );
  process.env.ALERT_SEARCH_MAX_USER_CONCURRENCY = '6';
  try {
    await new Probe().query({ query: 'SELECT 1' });
  } finally {
    delete process.env.ALERT_SEARCH_MAX_USER_CONCURRENCY;
  }
  expect(
    native.mock.calls[1][0].clickhouse_settings.max_concurrent_queries_for_user,
  ).toBe('6');
  expect(() =>
    readAlertBudget({ ALERT_SEARCH_MAX_USER_CONCURRENCY: '0' }),
  ).toThrow('ALERT_SEARCH_MAX_USER_CONCURRENCY');
});

it('does not swallow an override after a carriage-return comment', async () => {
  await expect(
    new Probe().query({
      query: 'SELECT 1 -- comment\r SETTINGS max_threads=99',
    }),
  ).rejects.toThrow('Alert search budget');
  expect(native).not.toHaveBeenCalled();
});

it('retries only server admission once with unchanged budgets and no concurrency increase', async () => {
  const rejection = new ClickHouseError({
    message: 'Synthetic admission rejection',
    code: '202',
    type: 'TOO_MANY_SIMULTANEOUS_QUERIES',
  });
  native.mockRejectedValueOnce(rejection);
  await new Probe().query({ query: 'SELECT 1' });
  expect(native).toHaveBeenCalledTimes(2);
  expect(native.mock.calls[0][0]).toEqual(native.mock.calls[1][0]);
  native.mockReset().mockRejectedValue(rejection);
  await expect(new Probe().query({ query: 'SELECT 1' })).rejects.toThrow(
    'Synthetic admission rejection',
  );
  expect(native).toHaveBeenCalledTimes(2);
});
it('never retries physical code 33 reads or unknown failures as admission rejections', async () => {
  native.mockRejectedValueOnce(
    new ClickHouseError({
      message: 'Synthetic map read error',
      code: '33',
      type: 'CANNOT_READ_ALL_DATA',
    }),
  );
  await expect(new Probe().query({ query: 'SELECT 1' })).rejects.toThrow(
    'Synthetic map read error',
  );
  expect(native).toHaveBeenCalledTimes(1);
});
