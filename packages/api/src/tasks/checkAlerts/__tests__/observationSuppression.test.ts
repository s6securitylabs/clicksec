jest.mock('@/tasks/checkAlerts/template', () => ({
  ...jest.requireActual('@/tasks/checkAlerts/template'),
  renderAlertTemplate: jest.fn().mockResolvedValue('Synthetic text'),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import SuppressionRule from '@/models/suppressionRule';
import { renderAlertTemplate } from '@/tasks/checkAlerts/template';

import { messageHarness, row } from './observationFixtures';

// Only persistence/delivery I/O is replaced. The real scheduler and suppression
// lookup select from the histories each preceding evaluation actually produced.
describe('notification suppression across missing observations (synthetic)', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  function setup() {
    const h = messageHarness({ suppression: true });
    const stored: ReturnType<typeof AlertHistory.hydrate>[] = [];
    const rule = new SuppressionRule({
      team: h.details.alert.team,
      alert: h.alertId,
      enabled: true,
      windowMinutes: 10,
    });
    const ruleQuery = SuppressionRule.findOne();
    jest.spyOn(ruleQuery, 'lean').mockResolvedValue(rule.toObject());
    jest.spyOn(SuppressionRule, 'findOne').mockReturnValue(ruleQuery);
    // Emulate the Mongo predicates over the findings of the checks before.
    jest
      .spyOn(AlertHistory, 'aggregate')
      .mockImplementation((pipeline: any) => {
        const { $match } = pipeline[0];
        const last = new Map<string, Date>();
        for (const {
          alert,
          group = '',
          fired,
          suppressed,
          createdAt,
        } of stored)
          if (
            String(alert) === String($match.alert) &&
            $match.group.$in.includes(group) &&
            createdAt >= $match.createdAt.$gte &&
            fired === $match.fired &&
            suppressed !== $match.suppressed.$ne
          )
            last.set(group, createdAt);
        return Promise.resolve(
          [...last].map(([_id, at]) => ({ _id, at })),
        ) as never;
      });
    const tick = async (data: ReturnType<typeof row>[], time: number) => {
      const histories = await h.evaluate(data, time);
      stored.push(...histories.map(history => new AlertHistory(history)));
      h.reload(histories);
      return histories;
    };
    const recent = () => {
      h.details.recentHistoryMap = new Map([
        [
          h.key(),
          stored.slice(-1).map(history => ({
            ...history.toObject(),
            _id: h.alertId,
          })),
        ],
      ]);
    };
    return { h, tick, recent };
  }

  it('suppresses the next tick after a backfilled breach sent before a missing final bucket', async () => {
    const { h, tick } = setup();
    h.prior(AlertState.OK, false);
    expect(await tick([row(0, 12)], 2)).toEqual([
      expect.objectContaining({ state: AlertState.ALERT, counts: 0 }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    await tick([row(2, 12)], 3);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
  });

  it('retains the send anchor when a backfilled breach recovers on measured zero before the next breach', async () => {
    const { h, tick } = setup();
    h.prior(AlertState.OK, false);
    await tick([row(0, 12), row(1, 0)], 2);
    await tick([row(2, 12)], 3);
    expect(
      jest.mocked(renderAlertTemplate).mock.calls.map(call => call[0].state),
    ).toEqual([AlertState.ALERT, AlertState.OK]);
    await tick([row(3, 12)], 4);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
    await tick([row(11, 12)], 12);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(3);
  });

  it("allows a different group incident within another group's suppression window", async () => {
    const { h, tick } = setup();
    h.prior(AlertState.OK, false);
    await tick([row(0, 12), row(1, 0)], 2);
    await tick([row(2, 0), row(2, 12, 'probe-b')], 3);
    expect(
      jest.mocked(renderAlertTemplate).mock.calls.map(call => call[0].state),
    ).toEqual([AlertState.ALERT, AlertState.OK, AlertState.ALERT]);
  });

  it('does not extend suppression with an unsent returning breach while rebuilding a streak', async () => {
    const { h, tick, recent } = setup();
    await tick([row(0, 12)], 1);
    h.details.alert.numConsecutiveWindows = 2;
    await tick([], 11);
    recent();
    expect(await tick([row(11, 12)], 12)).toEqual([
      expect.objectContaining({ state: AlertState.ALERT, counts: 1 }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    recent();
    // The problem is still the same one, so nobody hears of it again.
    await tick([row(12, 12)], 13);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    await tick([], 14);
    await tick([row(14, 0)], 15);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
    expect(renderAlertTemplate).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: AlertState.OK }),
    );
  });

  it('does not take a silenced problem for an announced one', async () => {
    const { h, tick } = setup();
    h.details.alert.silenced = {
      at: new Date(),
      until: new Date(Date.now() + 60_000),
    };
    expect(await tick([row(0, 12)], 1)).toEqual([
      expect.objectContaining({ state: AlertState.ALERT, fired: false }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
    h.details.alert.silenced = undefined;
    expect(await tick([row(1, 12)], 2)).toEqual([
      expect.objectContaining({ state: AlertState.ALERT, fired: true }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
  });

  it('marks a problem that comes back too soon as suppressed, not as sent', async () => {
    const { tick } = setup();
    await tick([row(0, 12)], 1);
    await tick([row(1, 0)], 2);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
    expect(await tick([row(2, 12)], 3)).toEqual([
      expect.objectContaining({
        state: AlertState.ALERT,
        fired: false,
        suppressed: true,
      }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
  });

  it('sends the plain text if the text of the alert cannot be written', async () => {
    const { h, tick } = setup();
    jest
      .mocked(renderAlertTemplate)
      .mockRejectedValueOnce(new Error('Synthetic mistake'));
    expect(await tick([row(0, 12)], 1)).toEqual([
      expect.objectContaining({ state: AlertState.ALERT, fired: true }),
    ]);
    expect(h.messages).toHaveLength(1);
  });
});
