jest.mock('@/tasks/checkAlerts/template', () => ({
  ...jest.requireActual('@/tasks/checkAlerts/template'),
  renderAlertTemplate: jest.fn().mockResolvedValue('Synthetic text'),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import Alert, { AlertState } from '@/models/alert';
import AlertHistory, { IAlertHistory } from '@/models/alertHistory';
import {
  getConsecutiveWindowHistories,
  getPreviousAlertHistories,
} from '@/tasks/checkAlerts';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { renderAlertTemplate } from '@/tasks/checkAlerts/template';

import { at, messageHarness, row } from './observationFixtures';

describe('observation persistence and restart (synthetic, no services)', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it('keeps insufficient data as the alert state instead of collapsing it to OK', async () => {
    const h = messageHarness();
    const histories = await h.evaluate([]);
    jest
      .spyOn(AlertHistory, 'create')
      .mockImplementation(async history => history);
    jest
      .spyOn(AlertHistory, 'deleteMany')
      .mockResolvedValue({ acknowledged: true, deletedCount: 0 });
    const update = jest.spyOn(Alert, 'updateOne').mockResolvedValue({
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: 1,
      upsertedCount: 0,
      upsertedId: h.alertId,
    });
    await new DefaultAlertProvider().updateAlertState(
      h.details.alert.id,
      histories,
      [],
    );
    expect(update).toHaveBeenCalledWith(expect.any(Object), {
      $set: { state: AlertState.INSUFFICIENT_DATA, executionErrors: [] },
    });
  });

  it('carries unresolved firing through the existing history aggregation after restart', async () => {
    const h = messageHarness();
    h.prior();
    const histories = await h.evaluate([]);
    const stored = new AlertHistory(histories[0]);
    expect(stored.validateSync()).toBeUndefined();
    const aggregate = jest.spyOn(AlertHistory, 'aggregate').mockResolvedValue([
      {
        _id: h.alertId,
        createdAt: stored.createdAt,
        state: stored.state,
        fired: stored.fired,
        group: stored.group,
      },
    ]);
    h.details.previousMap = await getPreviousAlertHistories(
      [h.details.alert.id],
      at(2),
    );
    expect(aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          $match: expect.objectContaining({ state: { $ne: AlertState.ERROR } }),
        }),
        expect.objectContaining({
          $group: expect.objectContaining({
            state: { $first: '$state' },
            fired: { $first: '$fired' },
          }),
        }),
      ]),
    );
    h.provider.updateAlertState.mockClear();
    expect(await h.evaluate([row(1, 0)], 2)).toEqual([
      expect.objectContaining({ state: AlertState.OK }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledTimes(1);
    expect(renderAlertTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ state: AlertState.OK }),
    );
  });

  it('does not count a carried firing without observations as a consecutive breach', async () => {
    const h = messageHarness();
    h.details.alert.numConsecutiveWindows = 2;
    h.prior();
    // A persisted missing window has no observed breach, even though it holds
    // an outstanding firing open. The aggregation must retain that distinction.
    jest.spyOn(AlertHistory, 'aggregate').mockResolvedValue([
      {
        _id: h.alertId,
        createdAt: at(0),
        state: AlertState.ALERT,
        fired: true,
        group: 'identity:probe-a',
        counts: 0,
      },
    ]);
    h.details.recentHistoryMap = await getConsecutiveWindowHistories(
      [h.details.alert],
      at(1),
    );
    const pipeline = jest.mocked(AlertHistory.aggregate).mock.calls[0][0];
    expect(pipeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          $project: expect.objectContaining({ counts: 1 }),
        }),
      ]),
    );
    expect(await h.evaluate([row(0, 12)])).toEqual([
      expect.objectContaining({ state: AlertState.ALERT, fired: undefined }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });

  it('requires observed consecutive breaches before a new firing', async () => {
    const h = messageHarness();
    h.details.alert.numConsecutiveWindows = 2;
    h.prior(AlertState.PENDING, false);
    h.details.recentHistoryMap = new Map([
      [
        h.key(),
        [
          {
            _id: h.alertId,
            createdAt: at(0),
            state: AlertState.PENDING,
            fired: false,
            group: 'identity:probe-a',
            counts: 1,
          },
        ],
      ],
    ]);
    expect(await h.evaluate([row(0, 12)])).toEqual([
      expect.objectContaining({ state: AlertState.ALERT, fired: true }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ state: AlertState.ALERT }),
    );
  });

  it('does not count missing windows toward an unfired pending condition', async () => {
    const h = messageHarness();
    h.details.alert.numConsecutiveWindows = 2;
    h.prior(AlertState.PENDING, false);
    h.reload(await h.evaluate([]));
    h.details.recentHistoryMap = new Map([
      [
        h.key(),
        [
          {
            _id: h.alertId,
            createdAt: at(1),
            state: AlertState.INSUFFICIENT_DATA,
            fired: false,
            group: 'identity:probe-a',
            counts: 0,
          },
        ],
      ],
    ]);
    expect(await h.evaluate([row(1, 12)], 2)).toEqual([
      expect.objectContaining({ state: AlertState.PENDING, fired: false }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });

  it.each([AlertState.ALERT, AlertState.PENDING])(
    'preserves %s priority over insufficient data in another group',
    async state => {
      const h = messageHarness();
      const histories: IAlertHistory[] = [
        {
          alert: h.alertId,
          createdAt: at(1),
          state,
          counts: 1,
          lastValues: [{ count: 12, startTime: at(0) }],
          group: 'identity:probe-a',
        },
        {
          alert: h.alertId,
          createdAt: at(1),
          state: AlertState.INSUFFICIENT_DATA,
          counts: 0,
          lastValues: [],
          group: 'identity:probe-b',
        },
      ];
      jest
        .spyOn(AlertHistory, 'create')
        .mockImplementation(async history => history);
      jest
        .spyOn(AlertHistory, 'deleteMany')
        .mockResolvedValue({ acknowledged: true, deletedCount: 0 });
      const update = jest.spyOn(Alert, 'updateOne').mockResolvedValue({
        acknowledged: true,
        matchedCount: 1,
        modifiedCount: 1,
        upsertedCount: 0,
        upsertedId: h.alertId,
      });
      await new DefaultAlertProvider().updateAlertState(
        h.details.alert.id,
        histories,
        [],
      );
      expect(update).toHaveBeenCalledWith(expect.any(Object), {
        $set: { state, executionErrors: [] },
      });
    },
  );
});

describe('saved-search event counts remain compatible', () => {
  beforeEach(() => jest.clearAllMocks());

  it('retains zero-match low-count alerting for explicit occurrence rules', async () => {
    const h = messageHarness({ savedSearch: true, grouped: false });
    h.details.alert.thresholdType = AlertThresholdType.BELOW;
    h.details.alert.threshold = 1;
    expect(await h.evaluate([])).toEqual([
      expect.objectContaining({
        state: AlertState.ALERT,
        lastValues: [{ count: 0, startTime: at(0) }],
      }),
    ]);
  });

  it('retains zero-match recovery for a grouped occurrence rule', async () => {
    const h = messageHarness({ savedSearch: true });
    h.prior();
    expect(await h.evaluate([])).toEqual([
      expect.objectContaining({
        state: AlertState.OK,
        group: 'identity:probe-a',
        lastValues: [{ count: 0, startTime: at(0) }],
      }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ state: AlertState.OK }),
    );
  });
});
