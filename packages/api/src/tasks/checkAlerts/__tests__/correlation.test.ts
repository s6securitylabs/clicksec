import {
  type CorrelationEvent,
  evaluateCorrelation,
} from '@/tasks/checkAlerts/correlation';

jest.retryTimes(0);

const minute = 60_000_000_000n;
const event = (
  id: string,
  entity: string,
  time: bigint,
  first = false,
  second = false,
): CorrelationEvent => ({
  eventId: id,
  contentHash: id.padEnd(64, '0'),
  entity,
  timestampNanos: time.toString(),
  first,
  second,
});
const bounds = {
  fromNanos: (10n * minute).toString(),
  toNanos: (11n * minute).toString(),
};
const rule = { shape: 'ordered-pair.v1' as const, withinMinutes: 5 };

describe('finite single-source correlation', () => {
  it('sorts out-of-order event time and counts each matching second event once', () => {
    const events = [
      event('second', 'alice', 10n * minute + 2n, false, true),
      event('foreign-entity', 'bob', 9n * minute, true),
      event('first', 'alice', 9n * minute, true),
      event('duplicate-first', 'alice', 8n * minute, true),
    ];
    expect(evaluateCorrelation(rule, events, bounds)).toEqual([
      { entity: 'alice', value: 1 },
    ]);
  });
  it('retains nanosecond ordering and never infers order from equal timestamps', () => {
    const at = 10n * minute;
    expect(
      evaluateCorrelation(
        rule,
        [event('a', 'x', at, true), event('b', 'x', at, false, true)],
        bounds,
      ),
    ).toEqual([]);
    expect(
      evaluateCorrelation(
        rule,
        [event('a', 'x', at, true), event('b', 'x', at + 1n, false, true)],
        bounds,
      ),
    ).toEqual([{ entity: 'x', value: 1 }]);
  });
  it('does not repeat earlier second events in a later committed window', () => {
    expect(
      evaluateCorrelation(
        rule,
        [
          event('a', 'x', 8n * minute, true),
          event('b', 'x', 9n * minute, false, true),
        ],
        bounds,
      ),
    ).toEqual([]);
  });
  it('bounds the preceding event interval and excludes the next window boundary', () => {
    expect(
      evaluateCorrelation(
        rule,
        [
          event('a', 'x', 5n * minute - 1n, true),
          event('b', 'x', 10n * minute, false, true),
        ],
        bounds,
      ),
    ).toEqual([]);
    expect(
      evaluateCorrelation(
        rule,
        [
          event('a', 'x', 10n * minute, true),
          event('b', 'x', 11n * minute, false, true),
        ],
        bounds,
      ),
    ).toEqual([]);
  });
  it('supports unordered co-occurrence only for distinct events within its stated interval', () => {
    const unordered = { ...rule, shape: 'same-entity-window.v1' as const };
    expect(
      evaluateCorrelation(
        unordered,
        [
          event('b', 'x', 10n * minute, false, true),
          event('a', 'x', 10n * minute + 1n, true),
        ],
        bounds,
      ),
    ).toEqual([{ entity: 'x', value: 1 }]);
    expect(
      evaluateCorrelation(
        unordered,
        [event('a', 'x', 10n * minute, true, true)],
        bounds,
      ),
    ).toEqual([]);
  });
  it('anchors an unordered pair crossing closed windows once at its later event', () => {
    const from = BigInt(Date.parse('2026-10-08T10:10:00Z')) * 1_000_000n;
    const events = [
      event('second', 'alice', from + 59_000_000_000n, false, true),
      event('first', 'alice', from + 61_000_000_000n, true),
    ];
    const windows = [0n, 1n].map(index => ({
      fromNanos: (from + index * minute).toString(),
      toNanos: (from + (index + 1n) * minute).toString(),
    }));
    // Both observations already exist. Each half-open bucket sees only events
    // before its end; the earlier closed bucket cannot observe a future match.
    expect(
      windows.map(window => evaluateCorrelation(rule, events, window)),
    ).toEqual([[], []]);
    const unordered = { ...rule, shape: 'same-entity-window.v1' as const };
    const values = windows.map(window =>
      evaluateCorrelation(unordered, events, window).reduce(
        (total, result) => total + result.value,
        0,
      ),
    );
    expect(values).toEqual([0, 1]);
    expect(values.reduce((total, value) => total + value, 0)).toBe(1);
  });
  it('deduplicates identical logical events and rejects conflicting identity content', () => {
    const a = event('a', 'x', 9n * minute, true);
    const b = event('b', 'x', 10n * minute, false, true);
    expect(evaluateCorrelation(rule, [a, a, b, b], bounds)).toEqual([
      { entity: 'x', value: 1 },
    ]);
    expect(() =>
      evaluateCorrelation(
        rule,
        [a, { ...a, contentHash: 'f'.repeat(64) }, b],
        bounds,
      ),
    ).toThrow(/conflicting/i);
  });
  it('refuses overflow and unsupported shapes rather than reporting a partial success', () => {
    expect(() =>
      evaluateCorrelation(
        rule,
        Array.from({ length: 5001 }, (_, i) =>
          event(String(i), 'x', 10n * minute),
        ),
        bounds,
      ),
    ).toThrow(/5000/);
    expect(() =>
      evaluateCorrelation(
        rule,
        Array.from({ length: 1001 }, (_, i) =>
          event(String(i), String(i), 10n * minute),
        ),
        bounds,
      ),
    ).toThrow(/1000/);
    expect(() =>
      evaluateCorrelation({ ...rule, withinMinutes: 61 }, [], bounds),
    ).toThrow(/60/);
  });
});

describe('unordered closed-window attribution', () => {
  const unordered = { ...rule, shape: 'same-entity-window.v1' as const };
  it('does not recount an earlier completed match when another first event appears later', () => {
    const events = [
      event('old-first', 'x', 2n * minute, true),
      event('second', 'x', 6n * minute, false, true),
      event('later-first', 'x', 10n * minute + 1n, true),
    ];
    expect(evaluateCorrelation(unordered, events, bounds)).toEqual([]);
  });
  it('anchors each matching second once using its earliest distinct first in the interval', () => {
    const events = [
      event('second', 'x', 9n * minute, false, true),
      event('first-a', 'x', 10n * minute + 1n, true),
      event('first-b', 'x', 10n * minute + 2n, true),
    ];
    expect(evaluateCorrelation(unordered, events, bounds)).toEqual([
      { entity: 'x', value: 1 },
    ]);
  });
  it('excludes self-pairing but accepts a distinct equal-time first', () => {
    const events = [
      event('a', 'x', 10n * minute, true, true),
      event('b', 'x', 10n * minute, true),
    ];
    expect(evaluateCorrelation(unordered, events, bounds)).toEqual([
      { entity: 'x', value: 1 },
    ]);
    expect(evaluateCorrelation(unordered, events.slice(0, 1), bounds)).toEqual(
      [],
    );
  });
  it('refuses a future completion until its own half-open window and excludes beyond-interval pairs', () => {
    expect(
      evaluateCorrelation(
        unordered,
        [
          event('second', 'x', 10n * minute, false, true),
          event('first', 'x', 11n * minute, true),
        ],
        bounds,
      ),
    ).toEqual([]);
    expect(
      evaluateCorrelation(
        unordered,
        [
          event('second', 'x', 5n * minute - 1n, false, true),
          event('first', 'x', 10n * minute, true),
        ],
        bounds,
      ),
    ).toEqual([]);
  });
});
