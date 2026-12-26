import { AlertThresholdType } from '@/models/alert';
import { addCounts, judgeLateLogs } from '@/tasks/checkAlerts/catchUp/lateLogs';

const MINUTE = 60_000;
const start = Date.UTC(2026, 11, 20);
const count = (minute: number, value: number, group = '') => ({
  group,
  window: new Date(start + minute * MINUTE),
  value,
});
const sum = (a: number, b: number) => a + b;
const judge = (
  alert: object,
  known: ReturnType<typeof count>[],
  late: ReturnType<typeof count>[],
) =>
  judgeLateLogs(
    { threshold: 5, thresholdType: AlertThresholdType.ABOVE, ...alert },
    known,
    late,
    sum,
    MINUTE,
  );
const minutes = (found: ReturnType<typeof judge>, group = '') =>
  found
    .get(group)
    ?.matches.map(({ startTime }) => (startTime.getTime() - start) / MINUTE);

describe('late logs', () => {
  it('adds up the slices for each window and group', () => {
    expect(
      addCounts(
        [count(0, 1), count(0, 2, 'a')],
        [count(0, 3), count(1, 4)],
        sum,
      ),
    ).toEqual([count(0, 4), count(0, 2, 'a'), count(1, 4)]);
  });

  it('matches only windows that did not fire before', () => {
    const found = judge(
      {},
      [count(0, 3), count(1, 9), count(2, 1)],
      [count(0, 2), count(1, 5), count(2, 1), count(3, 7)],
    );
    // 5 of 5 now, 14 had fired already, 2 is not enough, 7 had no finding.
    expect(minutes(found)).toEqual([0, 3]);
    expect(found.get('')?.values.map(value => value.count)).toEqual([
      5, 14, 2, 7,
    ]);
  });

  it('keeps the groups apart', () => {
    const found = judge(
      {},
      [count(0, 4, 'host:a'), count(0, 4, 'host:b')],
      [count(0, 1, 'host:a')],
    );
    expect([...found.keys()]).toEqual(['host:a']);
    expect(minutes(found, 'host:a')).toEqual([0]);
  });

  it('finds a run of windows that late logs complete', () => {
    const found = judge(
      { numConsecutiveWindows: 3 },
      [count(0, 6), count(1, 0), count(2, 6), count(3, 0)],
      [count(1, 6)],
    );
    expect(minutes(found)).toEqual([2]);
  });

  it('does not fire because there are more logs than a rule wants at least', () => {
    const found = judge(
      { thresholdType: AlertThresholdType.BELOW },
      [count(0, 2)],
      [count(0, 1)],
    );
    expect(minutes(found)).toEqual([]);
  });
});
