jest.mock('@/tasks/checkAlerts/template', () => ({
  ...jest.requireActual('@/tasks/checkAlerts/template'),
  renderAlertTemplate: jest.fn().mockResolvedValue('Synthetic text'),
}));
jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ObjectId } from 'mongodb';

import {
  getAlertEvaluations,
  getRecentAlertHistories,
  getRecentAlertHistoriesBatch,
} from '@/controllers/alertHistory';
import { AlertState } from '@/models/alert';
import AlertHistory, { IAlertHistory } from '@/models/alertHistory';

import { at, observationHarness, row } from './observationFixtures';

describe('history API observation truth (synthetic persistence I/O)', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it.each(['evaluations', 'recent', 'batch'])(
    'preserves a scheduler-produced missing window through %s history',
    async consumer => {
      const h = observationHarness();
      const histories = await h.evaluate([]);
      jest.spyOn(AlertHistory, 'aggregate').mockResolvedValue(
        consumer === 'evaluations'
          ? [{ _id: at(1), rows: histories }]
          : [
              {
                _id: at(1),
                states: histories.map(history => history.state),
                counts: 0,
                lastValues: histories.map(history => history.lastValues),
                errors: [],
                suppressed: [],
              },
            ],
      );
      const alertId = new ObjectId(h.alertId.toString());
      const data =
        consumer === 'evaluations'
          ? (
              await getAlertEvaluations({
                alertId,
                interval: '1m',
                limit: 10,
                startTime: at(0),
                endTime: at(2),
              })
            ).data
          : consumer === 'recent'
            ? await getRecentAlertHistories({
                alertId,
                interval: '1m',
                limit: 10,
              })
            : (
                await getRecentAlertHistoriesBatch(
                  [{ alertId, interval: '1m' }],
                  10,
                )
              ).get(alertId.toString());
      expect(data).toEqual([
        expect.objectContaining({
          state: AlertState.INSUFFICIENT_DATA,
          lastValues: [],
        }),
      ]);
    },
  );

  it.each([
    [AlertState.OK, AlertState.INSUFFICIENT_DATA],
    [AlertState.ALERT, AlertState.ALERT],
    [AlertState.PENDING, AlertState.PENDING],
    [AlertState.ERROR, AlertState.ERROR],
  ])(
    'preserves %s priority alongside an unobserved group',
    async (otherState, expected) => {
      const h = observationHarness();
      h.prior(AlertState.OK, false);
      const histories = await h.evaluate([row(0, 0, 'probe-b')]);
      const other = histories.find(
        history => history.group === 'identity:probe-b',
      )!;
      other.state = otherState;
      jest
        .spyOn(AlertHistory, 'aggregate')
        .mockResolvedValue([{ _id: at(1), rows: histories }]);
      const page = await getAlertEvaluations({
        alertId: new ObjectId(h.alertId.toString()),
        interval: '1m',
        limit: 10,
        startTime: at(0),
        endTime: at(2),
      });
      expect(page.data[0].state).toBe(expected);
      expect(page.data[0].groups).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            group: 'identity:probe-a',
            state: AlertState.INSUFFICIENT_DATA,
          }),
        ]),
      );
    },
  );

  it('reports an evaluation query failure as ERROR without inventing healthy observations', async () => {
    const h = observationHarness();
    h.prior();
    h.query.mockRejectedValueOnce(new Error('Synthetic timeout'));
    await h.evaluate([]);
    const [, errors, createdAt, analytics] =
      h.provider.recordAlertErrors.mock.calls[0];
    const history: Partial<IAlertHistory> = {
      state: AlertState.ERROR,
      errors,
      analytics,
      lastValues: [],
    };
    jest
      .spyOn(AlertHistory, 'aggregate')
      .mockResolvedValue([{ _id: createdAt, rows: [history] }]);
    const page = await getAlertEvaluations({
      alertId: new ObjectId(h.alertId.toString()),
      interval: '1m',
      limit: 10,
      startTime: at(0),
      endTime: at(2),
    });
    expect(h.provider.updateAlertState).not.toHaveBeenCalled();
    expect(page.data[0]).toMatchObject({
      state: AlertState.ERROR,
      lastValues: [],
      errors,
    });
  });
});
