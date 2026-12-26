import type { ChartConfigWithOptDateRange } from '@hyperdx/common-utils/dist/types';

import {
  partMerges,
  searchInParts,
} from '@/tasks/checkAlerts/evaluation/parts';

const HOUR = 60 * 60_000;
const start = Date.UTC(2026, 11, 20);
const bucket = new Date(start).toISOString();

const range: [Date, Date] = [new Date(start), new Date(start + 6 * HOUR)];
const config = (aggFn = 'count', more: object = {}) =>
  ({
    select: [{ aggFn, aggCondition: '', valueExpression: '' }],
    from: { databaseName: 'default', tableName: 'otel_logs' },
    where: '',
    timestampValueExpression: 'Timestamp',
    connection: 'c',
    granularity: '360 minute',
    ...more,
  }) as unknown as ChartConfigWithOptDateRange;

class ClickHouseError extends Error {
  constructor(readonly code: string) {
    super(`code ${code}`);
  }
}

/** A table that lets one search read at most this many hours. */
const table = (maxHours: number, code = '158') => {
  const read: number[] = [];
  const search = jest.fn(async (part: [Date, Date]) => {
    const [from, to] = part.map(date => date.getTime());
    const hours = (to - from) / HOUR;
    if (hours > maxHours) throw new ClickHouseError(code);
    read.push(hours);
    return {
      meta: [
        { name: 'value', type: 'UInt64' },
        { name: 'host', type: 'String' },
        { name: 'ts', type: 'DateTime' },
      ],
      // 64-bit numbers arrive as text.
      data: [
        { value: String(hours * 10), host: 'a', ts: bucket },
        ...(from === start ? [{ value: '1', host: 'b', ts: bucket }] : []),
      ],
      statistics: { elapsed: 0, rows_read: hours * 100, bytes_read: 1 },
    };
  });
  return { read, search };
};

describe('searchInParts', () => {
  it('asks once if the whole window fits', async () => {
    const { read, search } = table(6);
    await searchInParts(config(), range, search);
    expect(read).toEqual([6]);
  });

  it('adds up the parts of a window for each group', async () => {
    const { read, search } = table(2);
    const { data, statistics } = await searchInParts(config(), range, search);
    expect(read).toEqual([1.5, 1.5, 1.5, 1.5]);
    expect(data).toEqual([
      { value: 60, host: 'a', ts: bucket },
      { value: '1', host: 'b', ts: bucket },
    ]);
    // The next piece must not grow because each part was small.
    expect(statistics?.rows_read).toBe(600);
  });

  it('keeps the largest value for a maximum', async () => {
    const { search } = table(4);
    const { data } = await searchInParts(config('max'), range, search);
    expect(data[0].value).toBe(30);
  });

  it.each([
    ['an average', config('avg')],
    ['a ratio', config('count', { seriesReturnType: 'ratio' })],
    [
      'a minimum with its own condition',
      config('min', { select: [{ aggFn: 'min', aggCondition: 'a = 1' }] }),
    ],
    [
      'hand-written SQL',
      {
        configType: 'sql',
        sqlTemplate: 'SELECT 1',
        connection: 'c',
      } as unknown as ChartConfigWithOptDateRange,
    ],
  ])('does not split %s', async (_name, unsplittable) => {
    expect(partMerges(unsplittable)).toBeUndefined();
    const search = jest.fn().mockRejectedValue(new ClickHouseError('158'));
    await expect(searchInParts(unsplittable, range, search)).rejects.toThrow(
      '158',
    );
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('does not try again after another error', async () => {
    const { search } = table(2, '241');
    await expect(searchInParts(config(), range, search)).rejects.toThrow('241');
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('gives up when even five minutes are too much', async () => {
    const { search } = table(0);
    await expect(searchInParts(config(), range, search)).rejects.toThrow('158');
    expect(search.mock.calls.length).toBeLessThan(10);
  });
});
