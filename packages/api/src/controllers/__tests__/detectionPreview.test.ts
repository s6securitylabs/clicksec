import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import {
  bucketEventsIntoWindows,
  MAX_PREVIEW_EVENTS,
  MAX_PREVIEW_WINDOWS,
  PreviewBoundsError,
  previewDetection,
  previewDetectionFromEvents,
  type PreviewWindow,
} from '@/controllers/detectionPreview';
import { AlertState } from '@/models/alert';

const w = (
  startTime: string,
  value: number,
  group?: string,
): PreviewWindow => ({
  startTime,
  value,
  ...(group != null && { group }),
});

const above = {
  threshold: 5,
  thresholdType: AlertThresholdType.ABOVE,
  interval: '5m',
} as const;

describe('detection preview (SEC-07)', () => {
  it('reports per-window would-fire results and matched counts', () => {
    const r = previewDetection(above, [
      w('2026-09-09T10:00:00Z', 3),
      w('2026-09-09T10:05:00Z', 9),
    ]);
    expect(r.evaluated).toBe(2);
    expect(r.wouldFireCount).toBe(1);
    expect(r.windows.map(x => x.wouldFire)).toEqual([false, true]);
  });

  it('uses the same threshold semantics as the real evaluation loop', () => {
    expect(
      previewDetection(above, [w('2026-09-09T10:00:00Z', 5)]).windows[0]
        .exceededThreshold,
    ).toBe(true);
    expect(
      previewDetection(
        { ...above, thresholdType: AlertThresholdType.ABOVE_EXCLUSIVE },
        [w('2026-09-09T10:00:00Z', 5)],
      ).windows[0].exceededThreshold,
    ).toBe(false);
  });

  it('supports BETWEEN with its required upper bound', () => {
    const r = previewDetection(
      { ...above, thresholdMax: 10, thresholdType: AlertThresholdType.BETWEEN },
      [w('2026-09-09T10:00:00Z', 7), w('2026-09-09T10:05:00Z', 20)],
    );
    expect(r.windows.map(x => x.exceededThreshold)).toEqual([true, false]);
  });

  it('keeps groups independent', () => {
    const r = previewDetection(above, [
      w('2026-09-09T10:00:00Z', 9, 'host-a'),
      w('2026-09-09T10:00:00Z', 1, 'host-b'),
    ]);
    expect(
      Object.fromEntries(r.windows.map(x => [x.group, x.wouldFire])),
    ).toEqual({ 'host-a': true, 'host-b': false });
  });

  describe('consecutive-window rule is time-bounded (P9-HIGH-01)', () => {
    it('fires on genuinely adjacent breaching windows', () => {
      const r = previewDetection({ ...above, numConsecutiveWindows: 2 }, [
        w('2026-09-09T10:00:00Z', 9),
        w('2026-09-09T10:05:00Z', 9),
      ]);
      expect(r.windows.map(x => x.state)).toEqual([
        AlertState.PENDING,
        AlertState.ALERT,
      ]);
    });

    it('does NOT fire when the preceding breach is outside the lookback span', () => {
      // 10:00 and 10:05 breach, then a gap to 11:00. Production looks back only
      // (M-1) x interval = 5 minutes from 11:00, finds nothing, and stays
      // PENDING. Array adjacency would have fired here.
      const r = previewDetection({ ...above, numConsecutiveWindows: 3 }, [
        w('2026-09-09T10:00:00Z', 9),
        w('2026-09-09T10:05:00Z', 9),
        w('2026-09-09T11:00:00Z', 9),
      ]);
      const at11 = r.windows.find(x => x.startTime === '2026-09-09T11:00:00Z')!;
      expect(at11.exceededThreshold).toBe(true);
      expect(at11.wouldFire).toBe(false);
      expect(at11.state).toBe(AlertState.PENDING);
    });

    it('respects the interval when sizing the lookback span', () => {
      // Same shape at 1h interval: 10:00 and 11:00 ARE adjacent windows.
      const r = previewDetection(
        { ...above, interval: '1h', numConsecutiveWindows: 2 },
        [w('2026-09-09T10:00:00Z', 9), w('2026-09-09T11:00:00Z', 9)],
      );
      expect(r.windows[1].wouldFire).toBe(true);
    });

    it('does not let one group satisfy another group’s rule', () => {
      const r = previewDetection({ ...above, numConsecutiveWindows: 2 }, [
        w('2026-09-09T10:00:00Z', 9, 'host-a'),
        w('2026-09-09T10:05:00Z', 9, 'host-b'),
      ]);
      expect(r.wouldFireCount).toBe(0);
    });

    it('orders chronologically regardless of input order', () => {
      const r = previewDetection({ ...above, numConsecutiveWindows: 2 }, [
        w('2026-09-09T10:05:00Z', 9),
        w('2026-09-09T10:00:00Z', 9),
      ]);
      expect(r.windows.map(x => x.startTime)).toEqual([
        '2026-09-09T10:00:00Z',
        '2026-09-09T10:05:00Z',
      ]);
      expect(r.windows[1].wouldFire).toBe(true);
    });
  });

  describe('fixture events (P9-HIGH-02)', () => {
    it('buckets events into interval-aligned windows and counts per group', () => {
      const windows = bucketEventsIntoWindows(above, [
        { timestamp: '2026-09-09T10:00:10Z' },
        { timestamp: '2026-09-09T10:04:59Z' },
        { timestamp: '2026-09-09T10:05:01Z' },
      ]);
      expect(windows).toEqual([
        { startTime: '2026-09-09T10:00:00.000Z', value: 2 },
        { startTime: '2026-09-09T10:05:00.000Z', value: 1 },
      ]);
    });

    it('counts events per group key', () => {
      const windows = bucketEventsIntoWindows(above, [
        { timestamp: '2026-09-09T10:00:10Z', group: 'host-a' },
        { timestamp: '2026-09-09T10:00:20Z', group: 'host-a' },
        { timestamp: '2026-09-09T10:00:30Z', group: 'host-b' },
      ]);
      expect(windows).toEqual([
        { startTime: '2026-09-09T10:00:00.000Z', value: 2, group: 'host-a' },
        { startTime: '2026-09-09T10:00:00.000Z', value: 1, group: 'host-b' },
      ]);
    });

    it('evaluates a detection directly from events', () => {
      const events = Array.from({ length: 9 }, (_, i) => ({
        timestamp: `2026-09-09T10:00:${String(i).padStart(2, '0')}Z`,
      }));
      const r = previewDetectionFromEvents(above, events);
      expect(r.windows).toHaveLength(1);
      expect(r.windows[0].value).toBe(9);
      expect(r.windows[0].wouldFire).toBe(true);
    });

    it('rejects more events than the bound', () => {
      const tooMany = Array.from({ length: MAX_PREVIEW_EVENTS + 1 }, () => ({
        timestamp: '2026-09-09T10:00:00Z',
      }));
      expect(() => previewDetectionFromEvents(above, tooMany)).toThrow(
        PreviewBoundsError,
      );
    });
  });

  describe('bounds and honesty', () => {
    it('rejects an unparseable timestamp rather than sorting it lexicographically', () => {
      expect(() => previewDetection(above, [w('not-a-time', 9)])).toThrow(
        PreviewBoundsError,
      );
      expect(() =>
        bucketEventsIntoWindows(above, [{ timestamp: 'nope' }]),
      ).toThrow(PreviewBoundsError);
    });

    it('rejects a window set beyond the bound rather than truncating', () => {
      const tooMany = Array.from({ length: MAX_PREVIEW_WINDOWS + 1 }, (_, i) =>
        w(new Date(Date.UTC(2026, 8, 9, 0, i)).toISOString(), 9),
      );
      expect(() => previewDetection(above, tooMany)).toThrow(
        PreviewBoundsError,
      );
      expect(
        previewDetection(above, tooMany.slice(0, MAX_PREVIEW_WINDOWS))
          .evaluated,
      ).toBe(MAX_PREVIEW_WINDOWS);
    });

    it('reports an empty fixture set as evaluated-nothing, never as passing', () => {
      expect(previewDetection(above, [])).toMatchObject({
        evaluated: 0,
        wouldFireCount: 0,
        windows: [],
      });
      expect(previewDetectionFromEvents(above, [])).toMatchObject({
        evaluated: 0,
        wouldFireCount: 0,
      });
    });
  });
});
