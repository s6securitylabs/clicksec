import {
  counterVolume,
  estimateStorageCost,
  unsignedCount,
} from '@/governance/usageAccounting';

describe('exact measured storage cost', () => {
  it('keeps UInt64 observations exact above JavaScript integer precision', () => {
    expect(unsignedCount.parse('18446744073709551615')).toBe(
      '18446744073709551615',
    );
    expect(estimateStorageCost('18446744073709551615', '1.000000')).toEqual({
      amount: '17179869183.999999',
      period: '30-day snapshot',
    });
  });

  it('uses binary GiB and a caller supplied price with six decimal places', () => {
    expect(estimateStorageCost('1073741824', '0.125000')).toEqual({
      amount: '0.125000',
      period: '30-day snapshot',
    });
    expect(estimateStorageCost('0', '1')).toEqual({
      amount: '0.000000',
      period: '30-day snapshot',
    });
  });

  it('keeps missing prices unknown even for zero observed bytes', () => {
    expect(estimateStorageCost('0', undefined)).toBeNull();
  });

  it.each(['-1', '01', '1.5', '18446744073709551616', 'NaN'])(
    'refuses invalid or overflowing byte counts: %s',
    value => expect(() => unsignedCount.parse(value)).toThrow(),
  );

  it.each(['-1', '1e3', '1.0000001', '1000001', 'NaN'])(
    'refuses invalid prices: %s',
    price => expect(() => estimateStorageCost('1', price)).toThrow(),
  );
});

describe('observed destination counter volume', () => {
  const start = '2026-10-06T12:00:00.000Z';
  const end = '2026-10-06T12:00:30.000Z';
  const rows = [
    { instanceId: 'a', timestamp: start, value: 100 },
    { instanceId: 'a', timestamp: '2026-10-06T12:00:15.000Z', value: 105 },
    { instanceId: 'a', timestamp: end, value: 107 },
    { instanceId: 'b', timestamp: start, value: 999 },
    { instanceId: 'b', timestamp: '2026-10-06T12:00:15.000Z', value: 1000 },
    { instanceId: 'b', timestamp: end, value: 1003 },
  ];

  it('sums increments per instance instead of combining absolute counters', () => {
    expect(counterVolume(rows, start, end)).toEqual({
      status: 'available',
      units: '11',
      provenance: 'advisory',
    });
    expect(counterVolume([...rows].reverse(), start, end)).toEqual(
      counterVolume(rows, start, end),
    );
  });

  it('distinguishes an observed zero from a missing series', () => {
    expect(
      counterVolume(
        rows.map(row => ({ ...row, value: 100 })),
        start,
        end,
      ),
    ).toMatchObject({ status: 'available', units: '0' });
    expect(counterVolume([], start, end)).toMatchObject({
      status: 'unavailable',
    });
  });

  it('does not invent volume across gaps or resets', () => {
    expect(counterVolume(rows.slice(1), start, end)).toMatchObject({
      status: 'unavailable',
    });
    expect(
      counterVolume(
        rows.map(row => (row.timestamp === end ? { ...row, value: 0 } : row)),
        start,
        end,
      ),
    ).toMatchObject({ status: 'unavailable' });
  });

  it('refuses duplicate samples, unsafe values and outside-window observations', () => {
    for (const invalid of [
      [...rows, rows[0]],
      rows.map(row => ({ ...row, value: Number.MAX_SAFE_INTEGER + 1 })),
      [
        ...rows,
        { instanceId: 'a', timestamp: '2026-10-06T12:00:45.000Z', value: 108 },
      ],
    ]) {
      expect(counterVolume(invalid, start, end)).toMatchObject({
        status: 'unavailable',
      });
    }
  });
});
