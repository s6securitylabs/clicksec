jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ObjectId } from 'mongodb';
import mongoose from 'mongoose';

import { getAlertTransitionsInRange } from '@/controllers/alertHistory';
import Alert, { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import SuppressionRule from '@/models/suppressionRule';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { findSuppressedGroups } from '@/tasks/checkAlerts/suppressionService';
import * as requireAlertTemplate from '@/tasks/checkAlerts/template';

import { at, observationHarness, row } from './observationFixtures';

describe('missing observations and history consumers (synthetic)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not draw a recovery transition for a carried missing window', async () => {
    jest.spyOn(AlertHistory, 'aggregate').mockResolvedValue([
      { _id: at(0), states: [AlertState.ALERT] },
      { _id: at(1), states: [AlertState.ALERT] },
      { _id: at(2), states: [AlertState.OK] },
    ]);
    expect(
      await getAlertTransitionsInRange({
        alertId: new ObjectId(),
        interval: '1m',
        startTime: at(0),
        endTime: at(2),
      }),
    ).toEqual([
      { createdAt: at(0).toISOString(), state: AlertState.ALERT },
      { createdAt: at(2).toISOString(), state: AlertState.OK },
    ]);
  });

  it('does not rearm suppression from a carried firing without an observed breach', async () => {
    const alertId = new mongoose.Types.ObjectId().toString();
    const teamId = new mongoose.Types.ObjectId().toString();
    const rule = {
      _id: new mongoose.Types.ObjectId(),
      enabled: true,
      windowMinutes: 10,
    };
    const ruleQuery = SuppressionRule.findOne();
    jest.spyOn(ruleQuery, 'lean').mockResolvedValue(rule);
    jest.spyOn(SuppressionRule, 'findOne').mockReturnValue(ruleQuery);
    const lookup = jest
      .spyOn(AlertHistory, 'aggregate')
      .mockResolvedValue([{ _id: 'identity:probe-a', at: at(0) }]);
    const suppressedAt = (now: Date) =>
      findSuppressedGroups({
        teamId,
        alertId,
        groups: ['identity:probe-a'],
        now,
      });
    expect([...(await suppressedAt(at(9))).keys()]).toEqual([
      'identity:probe-a',
    ]);
    expect((await suppressedAt(at(11))).size).toBe(0);
    expect(lookup).toHaveBeenCalledWith([
      {
        $match: expect.objectContaining({
          fired: true,
          suppressed: { $ne: true },
        }),
      },
      expect.anything(),
    ]);
  });
  it.each([false, true])(
    'does not clear a carried firing when its history save fails but another group saves (returning=%s)',
    async returning => {
      const notification = jest
        .spyOn(requireAlertTemplate, 'renderAlertTemplate')
        .mockResolvedValue('Synthetic text');
      const h = observationHarness();
      h.prior();
      h.details.alert.numConsecutiveWindows = 2;
      const histories = await h.evaluate([
        ...(returning ? [row(0, 12)] : []),
        row(0, 0, 'probe-b'),
      ]);
      expect(
        histories.find(history => history.group === 'identity:probe-a'),
      ).toMatchObject({
        state: AlertState.ALERT,
        counts: returning ? 1 : 0,
      });
      jest.spyOn(AlertHistory, 'create').mockImplementation(async history => {
        if (
          history != null &&
          typeof history === 'object' &&
          'group' in history &&
          history.group === 'identity:probe-a'
        )
          throw new Error('Synthetic save failure');
        return history;
      });
      jest
        .spyOn(AlertHistory, 'deleteMany')
        .mockResolvedValue({ acknowledged: true, deletedCount: 0 });
      jest.spyOn(AlertHistory, 'updateOne').mockResolvedValue({
        acknowledged: true,
        matchedCount: 0,
        modifiedCount: 0,
        upsertedCount: 1,
        upsertedId: h.alertId,
      });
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
        $set: { state: AlertState.ALERT, executionErrors: [] },
      });
      expect(notification).not.toHaveBeenCalled();
    },
  );
});
