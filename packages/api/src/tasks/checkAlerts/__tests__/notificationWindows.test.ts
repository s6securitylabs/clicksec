jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { AlertState } from '@/models/alert';
import { processAlert } from '@/tasks/checkAlerts';
import * as templates from '@/tasks/checkAlerts/template';

import { messageHarness } from './observationFixtures';

const date = (iso: string) => new Date(iso);
const ts = (minute: string) => `2026-10-11T18:${minute}:00.000Z`;

describe('notification intervals match evaluated statistics', () => {
  afterEach(() => jest.restoreAllMocks());

  const setup = (interval: '1m' | '5m', scalar = false, grouped = false) => {
    const h = messageHarness({
      savedSearch: !scalar,
      grouped,
      number: scalar,
    });
    h.details.alert.interval = interval;
    h.details.alert.threshold = 2;
    jest
      .spyOn(templates, 'buildAlertMessageTemplateTitle')
      .mockReturnValue('Synthetic alert');
    const notify = jest
      .spyOn(templates, 'renderAlertTemplate')
      .mockResolvedValue('Synthetic text');
    const evaluate = async (now: string, data: unknown[]) => {
      h.query.mockResolvedValueOnce({
        data,
        meta: scalar
          ? [{ name: 'value', type: 'Float64' }]
          : [
              { name: 'ts', type: 'DateTime64(3)' },
              ...(grouped ? [{ name: 'identity', type: 'String' }] : []),
              { name: '__hdx_value', type: 'UInt64' },
            ],
      });
      await processAlert(
        date(now),
        h.details,
        h.client,
        'synthetic-connection',
        h.provider,
        h.webhooks,
      );
      expect(h.provider.recordAlertErrors).not.toHaveBeenCalled();
      return h.keep(h.provider.updateAlertState.mock.calls.at(-1)![1]);
    };
    const ranges = () =>
      notify.mock.calls.map(([call]) => ({
        state: call.state,
        start: call.view.startTime.toISOString(),
        end: call.view.endTime.toISOString(),
        value: call.view.value,
        group: call.view.group,
      }));
    return { ...h, evaluate, notify, ranges };
  };

  it('freezes the adverse 18:22–18:27 custom anchor: count 2 covers only 18:25–18:27', async () => {
    const h = setup('5m');
    h.details.alert.scheduleStartAt = date(ts('22'));
    const histories = await h.evaluate(ts('27'), [
      { ts: ts('25'), __hdx_value: 2 },
    ]);
    expect(h.query.mock.calls[0][0].config.dateRange).toEqual([
      date(ts('22')),
      date(ts('27')),
    ]);
    expect(h.ranges()).toEqual([
      {
        state: AlertState.ALERT,
        start: ts('25'),
        end: ts('27'),
        value: 2,
        group: '',
      },
    ]);
    expect(histories[0].lastValues).toEqual([
      { count: 0, startTime: date(ts('20')) },
      { count: 2, startTime: date(ts('25')) },
    ]);
    expect(histories[0].analytics?.backfilledBuckets).toBe(0);
  });

  it.each(['1m', '5m'] as const)(
    'preserves normal UTC %s trigger, recovery and same-window no-op',
    async interval => {
      const h = setup(interval);
      const start = interval === '1m' ? ts('24') : ts('20');
      const end = ts('25');
      const recoveryEnd = interval === '1m' ? ts('26') : ts('30');
      const triggered = await h.evaluate(end, [{ ts: start, __hdx_value: 2 }]);
      expect(h.ranges()[0]).toMatchObject({
        start,
        end,
        value: 2,
        state: AlertState.ALERT,
      });
      h.reload(triggered);
      const recovered = await h.evaluate(recoveryEnd, []);
      expect(h.ranges()[1]).toMatchObject({
        start: end,
        end: recoveryEnd,
        value: 0,
        state: AlertState.OK,
      });
      h.reload(recovered);
      const calls = h.query.mock.calls.length;
      await processAlert(
        date(recoveryEnd),
        h.details,
        h.client,
        'synthetic-connection',
        h.provider,
        h.webhooks,
      );
      expect(h.query).toHaveBeenCalledTimes(calls);
      expect(h.notify).toHaveBeenCalledTimes(2);
    },
  );

  it('clips both sides of a bucket when the query lies entirely inside it', async () => {
    const h = setup('5m');
    h.details.alert.scheduleStartAt = date(ts('22'));
    h.details.previousMap.set(h.details.alert.id, {
      createdAt: date('2026-10-11T18:25:45.123Z'),
      state: AlertState.OK,
    } as any);
    await h.evaluate(ts('27'), [{ ts: ts('25'), __hdx_value: 2 }]);
    expect(h.ranges()[0]).toMatchObject({
      start: '2026-10-11T18:25:45.123Z',
      end: ts('27'),
      value: 2,
    });
  });

  it('keeps grouped bucket counts distinct through clipped backfill and recovery', async () => {
    const h = setup('5m', false, true);
    h.details.alert.scheduleOffsetMinutes = 2;
    h.details.previousMap.set(h.details.alert.id, {
      createdAt: date(ts('22')),
      state: AlertState.OK,
    } as any);
    const histories = await h.evaluate(ts('32'), [
      { ts: ts('20'), identity: 'a', __hdx_value: 2 },
      { ts: ts('25'), identity: 'b', __hdx_value: 3 },
    ]);
    expect(h.ranges()).toEqual([
      // The worst group first, and all problems before the recoveries.
      {
        state: AlertState.ALERT,
        start: ts('25'),
        end: ts('30'),
        value: 3,
        group: 'identity:b',
      },
      {
        state: AlertState.ALERT,
        start: ts('22'),
        end: ts('25'),
        value: 2,
        group: 'identity:a',
      },
      {
        state: AlertState.OK,
        start: ts('30'),
        end: ts('32'),
        value: 0,
        group: 'identity:b',
      },
      {
        state: AlertState.OK,
        start: ts('30'),
        end: ts('32'),
        value: 0,
        group: 'identity:a',
      },
    ]);
    expect(histories.every(x => x.analytics?.backfilledBuckets === 1)).toBe(
      true,
    );
  });

  it.each(['1m', '5m'] as const)(
    'preserves timezone and sub-minute schedule anchors for %s',
    async interval => {
      const h = setup(interval);
      h.details.alert.scheduleStartAt = date('2026-10-11T23:52:30.123+05:30');
      h.details.alert.scheduleOffsetMinutes = 1; // startAt takes precedence
      const end =
        interval === '1m'
          ? '2026-10-11T18:23:30.123Z'
          : '2026-10-11T18:27:30.123Z';
      const bucket = interval === '1m' ? ts('23') : ts('25');
      const histories = await h.evaluate(end, [{ ts: bucket, __hdx_value: 2 }]);
      expect(h.ranges()[0]).toMatchObject({ start: bucket, end, value: 2 });
      expect(histories[0].analytics?.backfilledBuckets).toBe(0);
      expect(h.query.mock.calls[0][0].config.dateRange).toEqual([
        date('2026-10-11T18:22:30.123Z'),
        date(end),
      ]);
    },
  );

  it('labels a clipped first-bucket count with the anchor, without adding later bucket counts', async () => {
    const h = setup('5m');
    h.details.alert.scheduleOffsetMinutes = 2;
    await h.evaluate(ts('27'), [
      { ts: ts('20'), __hdx_value: 2 },
      { ts: ts('25'), __hdx_value: 1 },
    ]);
    expect(h.ranges()[0]).toMatchObject({
      start: ts('22'),
      end: ts('25'),
      value: 2,
    });
  });

  it.each(['1m', '5m'] as const)(
    'labels raw scalar %s trigger and recovery with the full queried range',
    async interval => {
      const h = setup(interval, true);
      const start = interval === '1m' ? ts('26') : ts('22');
      const end = ts('27');
      h.details.alert.scheduleStartAt = date(start);
      const histories = await h.evaluate(end, [{ value: 2 }]);
      expect(h.ranges()[0]).toMatchObject({
        start,
        end,
        value: 2,
        state: AlertState.ALERT,
      });
      h.reload(histories);
      const recoveryEnd = interval === '1m' ? ts('28') : ts('32');
      await h.evaluate(recoveryEnd, [{ value: 0 }]);
      expect(h.ranges()[1]).toMatchObject({
        start: end,
        end: recoveryEnd,
        value: 0,
        state: AlertState.OK,
      });
    },
  );
});
