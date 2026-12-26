import { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';
import { detectionSnapshotFromDocument } from '@/models/detectionVersionHistory';
import { MessageModel, ProblemModel } from '@/storage/notifications/model';
import { checkedAlerts } from '@/testSupport/checkedAlerts';
import { sendQueued } from '@/testSupport/sendQueued';

jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  // Webhooks may not point at this machine otherwise.
  WEBHOOK_HOSTNAME_ALLOWLIST: '127.0.0.1',
}));

// Older releases kept no problems. They sent during the check, and stored a
// receipt for each message with the check. Checks that such a release left
// waiting for a decision are tested in executionDelivery.int.test.ts.
describe('the first checks after an upgrade', () => {
  const { setup } = checkedAlerts();

  async function upgraded() {
    const context = await setup();
    const { alert, at, webhook } = context;
    /** The records of one check of an older release. */
    const olderCheck = async (
      minute: number,
      found: {
        group: string;
        state?: AlertState;
        fired?: boolean;
        suppressed?: boolean;
        receipt?: 'acknowledged' | 'failed' | 'abandoned';
      }[],
    ) => {
      const run = await DetectionExecution.create({
        _id: `${alert.team}:${alert.id}:${at(minute).toISOString()}`,
        team: alert.team,
        alert: alert._id,
        ruleVersion: 1,
        windowStart: at(minute),
        dateRange: [at(minute - 1), at(minute)],
        token: 'older-release',
        status: 'completed',
        snapshot: {
          rule: detectionSnapshotFromDocument(alert),
          query: { where: '', whereLanguage: 'sql', filters: [] },
        },
        notifications: found.flatMap(
          ({ group, state = AlertState.ALERT, receipt }) =>
            receipt
              ? [
                  {
                    key: `${minute} ${group}`,
                    group,
                    state,
                    targetId: webhook.id,
                    status: receipt,
                    reservedAt: at(minute),
                  },
                ]
              : [],
        ),
      });
      await AlertHistory.insertMany(
        found.map(({ receipt, state = AlertState.ALERT, ...finding }) => ({
          alert: alert._id,
          team: alert.team,
          createdAt: at(minute),
          counts: state === AlertState.ALERT ? 1 : 0,
          lastValues: [{ startTime: at(minute - 1), count: 5 }],
          state,
          fired: receipt === 'acknowledged' && state === AlertState.ALERT,
          executionId: run.id,
          ...finding,
        })),
      );
    };
    const sent = async () => {
      await sendQueued();
      return context.main.got.map(({ state }) => state);
    };
    return { ...context, olderCheck, sent };
  }
  const a = { group: 'host:a' };

  it('does not announce again what the older release announced, and sends its recovery', async () => {
    const { check, main, olderCheck, sent } = await upgraded();
    await olderCheck(1, [{ ...a, receipt: 'acknowledged' }]);
    await olderCheck(2, [{ ...a, receipt: 'acknowledged' }]);
    await check(3, { a: 5 });
    await check(4, { a: 5 });
    expect(await sent()).toEqual([]);
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(1);
    await check(5, { a: 0 });
    expect(await sent()).toEqual(['OK']);
    expect(main.got[0].body).toContain('host:a');
  });

  it('sends the recovery if the problem is over at the first check', async () => {
    const { check, olderCheck, sent } = await upgraded();
    await olderCheck(1, [{ ...a, receipt: 'acknowledged' }]);
    await check(2, {});
    await check(3, {});
    expect(await sent()).toEqual(['OK']);
    expect(await ProblemModel.countDocuments({ closedAt: null })).toBe(0);
  });

  it('sees behind repeats that a suppression rule held back', async () => {
    const { check, olderCheck, sent } = await upgraded();
    await olderCheck(1, [{ ...a, receipt: 'acknowledged' }]);
    await olderCheck(2, [{ ...a, suppressed: true }]);
    await check(3, { a: 5 });
    expect(await sent()).toEqual([]);
    await check(4, {});
    expect(await sent()).toEqual(['OK']);
  });

  it('does not take back what has ended before', async () => {
    const { check, olderCheck, sent } = await upgraded();
    await olderCheck(1, [{ ...a, receipt: 'acknowledged' }]);
    // Began and ended inside a late check.
    await olderCheck(2, [{ ...a, state: AlertState.OK, suppressed: true }]);
    await olderCheck(3, [{ ...a, suppressed: true }]);
    await check(4, {});
    expect(await sent()).toEqual([]);
  });

  it.each(['failed', 'abandoned'] as const)(
    'announces a problem whose older message was %s',
    async receipt => {
      const { check, olderCheck, sent } = await upgraded();
      await olderCheck(1, [{ ...a, receipt }]);
      await check(2, { a: 5 });
      expect(await sent()).toEqual(['ALERT']);
      await check(3, {});
      expect(await sent()).toEqual(['ALERT', 'OK']);
    },
  );

  it('takes over 15 groups without a message, and ends them with 11', async () => {
    const { check, olderCheck, sent } = await upgraded();
    const names = Array.from({ length: 15 }, (_, i) => `h${i}`);
    await olderCheck(
      1,
      names.map(name => ({ group: `host:${name}`, receipt: 'acknowledged' })),
    );
    const found = Object.fromEntries(names.map(name => [name, 5]));
    await check(2, found);
    expect(await MessageModel.countDocuments()).toBe(0);
    // A new group is announced as usual, together with the rest.
    await check(3, { ...found, new: 9 });
    expect(await sent()).toEqual(['ALERT']);
    await check(4, {});
    const states = await sent();
    expect(states).toHaveLength(12);
    expect(states.slice(1).every(state => state === 'OK')).toBe(true);
  });
});
