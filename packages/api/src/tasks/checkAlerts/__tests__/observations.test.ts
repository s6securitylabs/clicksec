jest.mock('@/tasks/checkAlerts/template', () => ({
  ...jest.requireActual('@/tasks/checkAlerts/template'),
  renderAlertTemplate: jest.fn().mockResolvedValue('Synthetic text'),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import { AlertState } from '@/models/alert';
import { renderAlertTemplate } from '@/tasks/checkAlerts/template';

import { at, messageHarness, row } from './observationFixtures';

describe('scheduled tile observations (synthetic)', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([false, true])(
    'keeps a vanished firing group unresolved (builder=%s)',
    async builder => {
      const h = messageHarness({ builder });
      h.prior();
      const histories = await h.evaluate([row(0, 0, 'probe-b')]);
      expect(histories).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            group: 'identity:probe-a',
            state: AlertState.ALERT,
            counts: 0,
            lastValues: [],
            fired: undefined,
          }),
        ]),
      );
      expect(renderAlertTemplate).not.toHaveBeenCalled();
    },
  );

  it('resolves only a measured recovery, including measured zero', async () => {
    const h = messageHarness();
    h.prior();
    const histories = await h.evaluate([row(0, 0)]);
    expect(histories[0]).toMatchObject({
      state: AlertState.OK,
      lastValues: [{ count: 0, startTime: at(0) }],
    });
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    expect(renderAlertTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ state: AlertState.OK }),
    );
  });

  it.each([false, true])(
    'does not synthesize zero from an empty result (grouped=%s)',
    async grouped => {
      const h = messageHarness({ grouped });
      h.details.alert.thresholdType = AlertThresholdType.BELOW;
      h.details.alert.threshold = 1;
      const histories = await h.evaluate([]);
      expect(histories).toEqual([
        expect.objectContaining({
          state: AlertState.INSUFFICIENT_DATA,
          counts: 0,
          lastValues: [],
        }),
      ]);
      expect(renderAlertTemplate).not.toHaveBeenCalled();
    },
  );

  it('does not page on an idle series without an explicit freshness observation', async () => {
    const h = messageHarness();
    h.prior(AlertState.OK, false);
    h.details.alert.thresholdType = AlertThresholdType.BELOW;
    h.details.alert.threshold = 1;
    expect(await h.evaluate([])).toEqual([
      expect.objectContaining({
        group: 'identity:probe-a',
        state: AlertState.INSUFFICIENT_DATA,
        lastValues: [],
      }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });

  it('evaluates explicit zero in a freshness/expected-work result', async () => {
    const h = messageHarness();
    h.details.alert.thresholdType = AlertThresholdType.BELOW;
    h.details.alert.threshold = 1;
    expect(await h.evaluate([row(0, 0)])).toEqual([
      expect.objectContaining({
        state: AlertState.ALERT,
        counts: 1,
        lastValues: [{ count: 0, startTime: at(0) }],
      }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ state: AlertState.ALERT }),
    );
  });

  it.each([null, NaN, Infinity])(
    'treats an unusable value %s as no observation',
    async value => {
      const h = messageHarness();
      h.prior();
      expect(await h.evaluate([row(0, value)])).toEqual([
        expect.objectContaining({
          state: AlertState.ALERT,
          counts: 0,
          lastValues: [],
        }),
      ]);
      expect(renderAlertTemplate).not.toHaveBeenCalled();
    },
  );

  it('retains the identity of a new series whose value is missing', async () => {
    const h = messageHarness();
    expect(await h.evaluate([row(0, null)])).toEqual([
      expect.objectContaining({
        group: 'identity:probe-a',
        state: AlertState.INSUFFICIENT_DATA,
        lastValues: [],
      }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });

  it('replaces the unknown empty-group anchor when identities become observable', async () => {
    const h = messageHarness();
    h.reload(await h.evaluate([]));
    expect(await h.evaluate([row(1, 0)], 2)).toEqual([
      expect.objectContaining({
        group: 'identity:probe-a',
        state: AlertState.OK,
      }),
    ]);
  });

  it('keeps a legacy firing without the fired marker unresolved', async () => {
    const h = messageHarness();
    h.prior();
    h.details.previousMap.get(h.key())!.fired = undefined;
    expect(await h.evaluate([])).toEqual([
      expect.objectContaining({
        state: AlertState.ALERT,
        fired: undefined,
        lastValues: [],
      }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });

  it('keeps a breach followed by a missing backfilled bucket firing', async () => {
    const h = messageHarness();
    h.prior(AlertState.OK, false);
    const histories = await h.evaluate([row(0, 12)], 2);
    expect(histories[0]).toMatchObject({
      state: AlertState.ALERT,
      fired: true,
      counts: 0,
      lastValues: [{ count: 12, startTime: at(0) }],
    });
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    expect(renderAlertTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ state: AlertState.ALERT }),
    );
  });

  it('does not treat an early backfilled recovery as current health after disappearance', async () => {
    const h = messageHarness();
    h.prior();
    const histories = await h.evaluate([row(0, 0)], 2);
    expect(histories[0]).toMatchObject({
      state: AlertState.ALERT,
      fired: undefined,
      counts: 0,
      lastValues: [{ count: 0, startTime: at(0) }],
    });
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });

  it('retains firing through missing ticks and resolves once after history reload', async () => {
    const h = messageHarness();
    h.prior();
    h.reload(await h.evaluate([]));
    h.reload(await h.evaluate([], 2));
    expect(renderAlertTemplate).not.toHaveBeenCalled();
    expect(await h.evaluate([row(2, 0)], 3)).toEqual([
      expect.objectContaining({ state: AlertState.OK }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
  });

  it('does not turn an unfired pending condition into a missing-data page or resolution', async () => {
    const h = messageHarness();
    h.prior(AlertState.PENDING, false);
    expect(await h.evaluate([])).toEqual([
      expect.objectContaining({
        state: AlertState.INSUFFICIENT_DATA,
        fired: false,
        lastValues: [],
      }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });

  it('records query failure separately without updating evaluation state', async () => {
    const h = messageHarness();
    h.prior();
    h.query.mockRejectedValueOnce(new Error('synthetic query failure'));
    await h.evaluate([]);
    expect(h.provider.updateAlertState).not.toHaveBeenCalled();
    expect(h.provider.recordAlertErrors).toHaveBeenCalledWith(
      h.details.alert.id,
      [
        expect.objectContaining({
          type: 'QUERY_ERROR',
          message: 'synthetic query failure',
        }),
      ],
      at(1),
      expect.any(Object),
      expect.objectContaining({ executionId: 'synthetic-execution' }),
    );
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });
});
