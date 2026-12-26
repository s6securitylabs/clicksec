import { AlertThresholdType } from '@/models/alert';
import type { IAlertGap } from '@/models/alertGap';
import {
  countWindowsBefore,
  evaluatePiece,
} from '@/tasks/checkAlerts/catchUp/evaluate';
import { summaryText } from '@/tasks/checkAlerts/catchUp/messages';
import {
  nextPieceWindows,
  shareOfLimit,
} from '@/tasks/checkAlerts/catchUp/pieceSize';
import { retentionMs } from '@/tasks/checkAlerts/catchUp/storedLogs';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute));
const minutes = (values: { startTime: Date }[]) =>
  values.map(({ startTime }) => startTime.getUTCMinutes());

describe('evaluatePiece', () => {
  const evaluate = (
    counts: Record<number, number>,
    options: Partial<Parameters<typeof evaluatePiece>[0]> = {},
  ) =>
    evaluatePiece({
      alert: { threshold: 5, thresholdType: AlertThresholdType.ABOVE },
      meta: {
        type: 'time_series',
        timestampColumnName: 'ts',
        valueColumnNames: new Set(['count']),
      } as never,
      rows: Object.entries(counts).map(([minute, count]) => ({
        ts: at(Number(minute)).toISOString(),
        count,
      })),
      read: [at(0), at(25)],
      piece: [at(0), at(25)],
      windowSizeInMins: 5,
      hasGroupBy: false,
      missingIsZero: true,
      ...options,
    }).get('')!;

  it('judges each window by itself', () => {
    const { values, matches } = evaluate({ 5: 7, 15: 4, 20: 5 });
    expect(values.map(({ count }) => count)).toEqual([0, 7, 0, 4, 5]);
    expect(minutes(matches)).toEqual([5, 20]);
  });

  it('gives a chart no value for a window without data', () => {
    const { values } = evaluate({ 5: 7 }, { missingIsZero: false });
    expect(minutes(values)).toEqual([5]);
  });

  it('follows a run of windows over the start of the piece', () => {
    const alert = {
      threshold: 5,
      thresholdType: AlertThresholdType.ABOVE,
      numConsecutiveWindows: 3,
    };
    const { values, matches } = evaluate(
      { 0: 9, 5: 9, 10: 9, 20: 9 },
      { alert, piece: [at(10), at(25)] },
    );
    // The first two windows belong to the piece before and only help to count.
    expect(minutes(values)).toEqual([10, 15, 20]);
    expect(minutes(matches)).toEqual([10]);
  });

  it('finds a run that ends after the missed period', () => {
    const { values, matches } = evaluate(
      { 10: 9, 15: 9 },
      {
        alert: {
          threshold: 5,
          thresholdType: AlertThresholdType.ABOVE,
          numConsecutiveWindows: 2,
        },
        piece: [at(0), at(15)],
        read: [at(0), at(20)],
      },
    );
    expect(minutes(values)).toEqual([0, 5, 10]);
    expect(minutes(matches)).toEqual([15]);
  });
});

describe('countWindowsBefore', () => {
  const alert = { threshold: 5, thresholdType: AlertThresholdType.ABOVE };
  const finding = (
    end: number,
    group: string,
    ...values: [number, number][]
  ) => ({
    createdAt: at(end),
    group,
    lastValues: values.map(([start, count]) => ({
      startTime: at(start),
      count,
    })),
  });
  const count = (...findings: ReturnType<typeof finding>[]) =>
    Object.fromEntries(
      countWindowsBefore(alert, findings, at(15), 5 * 60_000, 3),
    );

  it('counts windows for each group, not findings', () => {
    expect(
      count(
        finding(15, 'a', [10, 9]),
        finding(15, 'b', [10, 9]),
        finding(15, 'c', [10, 1]),
        finding(10, 'a', [5, 9]),
        finding(5, 'b', [0, 9]),
      ),
    ).toEqual({ a: 2, b: 1 });
  });

  it('counts each window of a check that covered several', () => {
    expect(count(finding(15, '', [0, 9], [5, 9], [10, 9]))).toEqual({ '': 3 });
  });

  it('knows that a chart with one value stores the end of the window', () => {
    expect(count(finding(15, '', [15, 9]), finding(10, '', [5, 9]))).toEqual({
      '': 2,
    });
  });
});

describe('the size of a piece', () => {
  it('grows while the search reads little, and stays when it reads more', () => {
    expect(nextPieceWindows(4, 0.1)).toBe(8);
    expect(nextPieceWindows(4, 0.5)).toBe(4);
    expect(nextPieceWindows(4, 0.95)).toBe(4);
    expect(nextPieceWindows(400, 0.1)).toBe(500);
  });

  it('grows only a little when ClickHouse gives no figures', () => {
    expect(shareOfLimit({ data: [] })).toBeUndefined();
    expect(nextPieceWindows(8, undefined)).toBe(16);
    expect(nextPieceWindows(16, undefined)).toBe(16);
  });

  it('uses the limit that is nearer', () => {
    expect(
      shareOfLimit({ statistics: { rows_read: 100_000, bytes_read: 1 } }),
    ).toBeCloseTo(0.1);
    expect(
      shareOfLimit({
        statistics: { rows_read: 1, bytes_read: 256 * 1024 * 1024 },
      }),
    ).toBeCloseTo(0.5);
  });
});

describe('retentionMs', () => {
  const HOUR = 60 * 60_000;
  it.each([
    ['TTL TimestampTime + toIntervalDay(30) SETTINGS a = 1', 720 * HOUR],
    ['TTL toDate(Timestamp) + INTERVAL 48 HOUR', 48 * HOUR],
    ['ORDER BY Timestamp SETTINGS a = 1', undefined],
  ])('reads %s', (definition, expected) => {
    expect(retentionMs(`CREATE TABLE a (b Int8) ${definition}`)).toBe(expected);
  });
});

describe('summaryText', () => {
  it('names the period, the matches and what was not checked', () => {
    const text = summaryText(
      {
        from: at(0),
        to: at(50),
        matches: 2,
        firstMatch: at(5),
        lastMatch: at(20),
        leftOut: [{ from: at(30), to: at(35), reason: 'too_large' }],
      } as IAlertGap,
      false,
    );
    expect(text).toMatchInlineSnapshot(`
      "This rule did not check its logs on time from Dec 20 10:00:00 AM to Dec 20 10:50:00 AM (UTC). That time has now been worked through.
      It matched in 2 windows, counted for each group, the first starting at Dec 20 10:05:00 AM and the last at Dec 20 10:20:00 AM (UTC).
      Not checked: Dec 20 10:30:00 AM to Dec 20 10:35:00 AM (UTC), because one window reads more than a search may.
      The findings are on the page of the rule. This message is only about that time, not about whether the rule is firing now."
    `);
  });
});
