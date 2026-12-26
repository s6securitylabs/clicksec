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
import { renderAlertTemplate } from '@/tasks/checkAlerts/template';

import { at, observationHarness, row } from './observationFixtures';
import { saveFailureHarness } from './observationSaveFixtures';

// Synthetic persistence faults. Reload consumes only records acknowledged by
// the persistence doubles, never the evaluator's unsaved in-memory histories.
describe('group history save failures across scheduler reload', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it('retains a successfully notified new group after its insert fails and only an unrelated healthy group is observed on reload', async () => {
    const { h, tick, stored, states } = saveFailureHarness();
    await tick([row(0, 12), row(0, 0, 'probe-b')], 1);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    expect(renderAlertTemplate).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: AlertState.ALERT }),
    );
    const next = await tick([row(1, 0, 'probe-b')], 2);
    expect(states).toEqual([AlertState.ALERT, AlertState.ALERT]);
    expect(stored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          group: 'identity:probe-a',
          state: AlertState.ALERT,
          fired: true,
          createdAt: at(1),
        }),
      ]),
    );
    expect(next).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          group: 'identity:probe-a',
          state: AlertState.ALERT,
          lastValues: [],
          fired: undefined,
        }),
      ]),
    );
    await tick([row(2, 0), row(2, 0, 'probe-b')], 3);
    expect(h.details.alert.state).toBe(AlertState.OK);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
    expect(renderAlertTemplate).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: AlertState.OK }),
    );
  });

  it.each([AlertState.INSUFFICIENT_DATA, AlertState.PENDING])(
    'keeps computed %s when its group insert fails alongside a healthy group',
    async state => {
      const { h, tick, update } = saveFailureHarness();
      h.prior(AlertState.OK, false);
      if (state === AlertState.PENDING)
        h.details.alert.numConsecutiveWindows = 2;
      await tick(
        [
          ...(state === AlertState.PENDING ? [row(0, 12)] : []),
          row(0, 0, 'probe-b'),
        ],
        1,
      );
      expect(update).toHaveBeenCalledWith(expect.any(Object), {
        $set: { state, executionErrors: [] },
      });
      expect(renderAlertTemplate).not.toHaveBeenCalled();
      await tick([row(1, 0, 'probe-b')], 2);
      expect(h.details.alert.state).toBe(AlertState.INSUFFICIENT_DATA);
    },
  );

  it.each([AlertState.ALERT, AlertState.PENDING, AlertState.INSUFFICIENT_DATA])(
    'does not report OK or swallow exhausted persistence failures for computed %s',
    async state => {
      const { h, provider, states } = saveFailureHarness({ failRepair: true });
      h.prior(AlertState.OK, false);
      if (state === AlertState.PENDING)
        h.details.alert.numConsecutiveWindows = 2;
      const histories = await h.evaluate([
        ...(state === AlertState.INSUFFICIENT_DATA ? [] : [row(0, 12)]),
        row(0, 0, 'probe-b'),
      ]);
      await expect(
        provider.updateAlertState(h.details.alert.id, histories, []),
      ).rejects.toThrow('Alert group history persistence failed');
      expect(states.at(-1)).toBe(state);
      expect(AlertHistory.deleteMany).not.toHaveBeenCalled();
      expect(h.provider.recordAlertErrors).toHaveBeenCalledWith(
        h.details.alert.id,
        [
          expect.objectContaining({
            type: 'UNKNOWN',
            message: expect.stringContaining(
              'Alert group history persistence failed;',
            ),
          }),
        ],
        at(1),
        expect.any(Object),
        expect.objectContaining({ executionId: 'synthetic-execution' }),
      );
    },
  );

  it('repairs a lost insert acknowledgment without duplicating the notified group/window', async () => {
    const { h, tick, stored, repair } = saveFailureHarness();
    jest.mocked(AlertHistory.create).mockImplementationOnce(async history => {
      stored.push(new AlertHistory(history).toObject());
      throw new Error('Synthetic lost insert acknowledgment');
    });
    await tick([row(0, 12)], 1);
    expect(stored).toHaveLength(1);
    expect(repair).toHaveBeenCalledWith(
      {
        alert: h.alertId,
        group: 'identity:probe-a',
        createdAt: at(1),
        state: { $ne: AlertState.ERROR },
      },
      {
        $set: expect.objectContaining({ state: AlertState.ALERT, fired: true }),
      },
      { upsert: true, runValidators: true },
    );
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
  });

  it('retains the durable overall incident and records an error if every write for its new group fails before reload', async () => {
    const { h, tick, states } = saveFailureHarness({ failRepair: true });
    await tick([row(0, 12), row(0, 0, 'probe-b')], 1);
    expect(h.details.alert.state).toBe(AlertState.ALERT);
    expect(h.details.previousMap.has(h.key())).toBe(false);
    const foreign = observationHarness();
    foreign.prior();
    for (const [key, history] of foreign.details.previousMap)
      h.details.previousMap.set(key, history);
    await tick([row(1, 0, 'probe-b')], 2);
    expect(h.details.alert.state).toBe(AlertState.ALERT);
    expect(states).toEqual([AlertState.ALERT]);
    expect(h.provider.recordAlertErrors).toHaveBeenCalledTimes(2);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
  });

  it("does not adopt another alert/source's outstanding group", async () => {
    const { h, tick } = saveFailureHarness();
    const foreign = observationHarness();
    foreign.prior();
    for (const [key, history] of foreign.details.previousMap)
      h.details.previousMap.set(key, history);
    expect(await tick([], 1)).toEqual([
      expect.objectContaining({
        state: AlertState.INSUFFICIENT_DATA,
        group: undefined,
        lastValues: [],
      }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });
});
