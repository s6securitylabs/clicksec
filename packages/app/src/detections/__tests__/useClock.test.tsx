import { renderHook } from '@testing-library/react';

import { useClock } from '@/detections/useClock';

// The tests run in New York time, with the 12-hour clock.
const NOW = Date.parse('2026-01-10T18:00:00Z');
const getClock = () => renderHook(() => useClock(NOW)).result.current;

describe('useClock', () => {
  it('leaves out the day for today and the year for this year', () => {
    const { format } = getClock();
    expect(format('2026-01-10T15:00:00Z')).toBe('10:00 AM');
    expect(format('2026-01-09T15:00:00Z')).toBe('Jan 9, 10:00 AM');
    // The same day a year ago is not today.
    expect(format('2025-01-10T15:00:00Z')).toBe('Jan 10, 2025, 10:00 AM');
  });

  it('repeats the day at the end of a range only when it is another one', () => {
    const { range } = getClock();
    expect(range('2026-01-05T15:00:00Z', '2026-01-05T15:05:00Z')).toBe(
      'Jan 5, 10:00 AM to 10:05 AM',
    );
    expect(range('2026-01-06T04:55:00Z', '2026-01-06T05:05:00Z')).toBe(
      'Jan 5, 11:55 PM to Jan 6, 12:05 AM',
    );
  });

  it('names the zone with the offset of the time it is about', () => {
    const { zone, zoneAt } = getClock();
    expect(zone).toBe('New York time, GMT-5');
    expect(zoneAt('2026-07-01T12:00:00Z')).toBe('New York time, GMT-4');
  });

  it('says so when a time cannot be read, and does not fail', () => {
    const { format, moment, zoneAt } = getClock();
    expect(format('nothing')).toBe('Time unknown');
    expect(moment('nothing')).toBe('Time unknown');
    expect(zoneAt('nothing')).toBe('New York time');
  });
});
