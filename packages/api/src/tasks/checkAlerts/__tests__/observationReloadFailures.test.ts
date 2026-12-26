jest.mock('@/tasks/checkAlerts/template', () => ({
  ...jest.requireActual('@/tasks/checkAlerts/template'),
  renderAlertTemplate: jest.fn().mockResolvedValue('Synthetic text'),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { AlertState } from '@/models/alert';
import { renderAlertTemplate } from '@/tasks/checkAlerts/template';

import { at, row } from './observationFixtures';
import { saveFailureHarness } from './observationSaveFixtures';

// Real scheduler, default state/error provider and history reload. Persistence,
// ClickHouse observations and notification rendering are synthetic.
describe('exhausted group writes cannot infer recovery after reload', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it('retains the lost notified A incident when B has firing history and then measures zero', async () => {
    const { h, tick, stored, states } = saveFailureHarness({
      failRepair: true,
      realErrors: true,
    });
    await tick([row(0, 12), row(0, 12, 'probe-b')], 1);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
    expect(h.details.previousMap.has(h.key())).toBe(false);
    expect(h.details.previousMap.get(h.key('identity:probe-b'))?.state).toBe(
      AlertState.ALERT,
    );
    expect(stored.some(history => history.group === 'identity:probe-a')).toBe(
      false,
    );
    expect(stored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          group: 'identity:probe-b',
          state: AlertState.ALERT,
          fired: true,
        }),
      ]),
    );
    await tick([row(1, 0, 'probe-b')], 2);
    expect(h.details.alert.state).toBe(AlertState.ALERT);
    expect(states).not.toContain(AlertState.OK);
    expect(h.details.alert.executionErrors).toEqual([
      expect.objectContaining({
        type: 'UNKNOWN',
        message: expect.stringContaining('identity:probe-a'),
      }),
    ]);
    const incident = h.details.alert.executionErrors?.[0].message;
    expect(incident).toContain(
      JSON.stringify({
        group: 'identity:probe-a',
        createdAt: at(1),
        state: AlertState.ALERT,
        fired: true,
      }),
    );
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
    expect(stored.some(history => history.state === AlertState.OK)).toBe(false);
    // A third freshly reloaded tick must retain the same incident/error.
    await tick([row(2, 0, 'probe-b')], 3);
    expect(h.details.alert.state).toBe(AlertState.ALERT);
    expect(h.details.alert.executionErrors?.[0].message).toBe(incident);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(2);
  });

  it.each([AlertState.PENDING, AlertState.INSUFFICIENT_DATA])(
    'retains evidence of a newly observed lost %s group after healthy B persists',
    async state => {
      const { h, tick, stored, states } = saveFailureHarness({
        failRepair: true,
        realErrors: true,
      });
      if (state === AlertState.PENDING)
        h.details.alert.numConsecutiveWindows = 2;
      await tick(
        [
          row(0, state === AlertState.PENDING ? 12 : null),
          row(0, 0, 'probe-b'),
        ],
        1,
      );
      expect(h.details.alert.state).toBe(state);
      expect(h.details.previousMap.has(h.key())).toBe(false);
      expect(stored.some(history => history.group === 'identity:probe-a')).toBe(
        false,
      );
      await tick([row(1, 0, 'probe-b')], 2);
      expect(h.details.alert.state).toBe(state);
      expect(states).not.toContain(AlertState.OK);
      expect(h.details.alert.executionErrors).toEqual([
        expect.objectContaining({
          type: 'UNKNOWN',
          message: expect.stringContaining('identity:probe-a'),
        }),
      ]);
      expect(renderAlertTemplate).not.toHaveBeenCalled();
    },
  );
});
