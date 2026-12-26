import { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import { getPreviousAlertHistories } from '@/tasks/checkAlerts/evaluationHistories';

import { at, observationHarness } from './observationFixtures';

jest.mock('@/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

afterEach(() => jest.restoreAllMocks());

it.each([
  {
    label: 'open delivered alert',
    state: AlertState.ALERT,
    fired: true,
    open: true,
  },
  {
    label: 'open legacy alert',
    state: AlertState.ALERT,
    fired: undefined,
    open: true,
  },
  {
    label: 'pending delivered incident',
    state: AlertState.PENDING,
    fired: true,
    open: true,
  },
  {
    label: 'already resolved incident',
    state: AlertState.OK,
    fired: true,
    open: false,
  },
  {
    label: 'unacknowledged alert',
    state: AlertState.ALERT,
    fired: false,
    open: false,
  },
  { label: 'missing earlier history', state: null, fired: false, open: false },
])(
  'finds behind a suppressed repeat whether there is an $label',
  async ({ state, fired, open }) => {
    const h = observationHarness({ savedSearch: true });
    h.details.alert.threshold = 2;
    const suppressed = {
      _id: h.alertId,
      createdAt: at(1),
      group: 'identity:probe-a',
      state: AlertState.ALERT,
      fired: false,
      suppressed: true,
    };
    jest.spyOn(AlertHistory, 'aggregate').mockResolvedValue([suppressed]);
    const prior = {
      sort: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      maxTimeMS: jest.fn().mockReturnThis(),
      lean: jest
        .fn()
        .mockResolvedValue(
          state == null ? null : { createdAt: at(0), state, fired },
        ),
    };
    const lookup = jest
      .spyOn(AlertHistory, 'findOne')
      .mockReturnValue(prior as never);
    h.details.previousMap = await getPreviousAlertHistories(
      [h.alertId.toString()],
      at(2),
    );
    try {
      expect(h.details.previousMap.get(h.key())?.notificationOutstanding).toBe(
        open,
      );
      expect(lookup).toHaveBeenCalledWith({
        alert: h.alertId,
        group: 'identity:probe-a',
        createdAt: {
          $lt: at(1),
          $gte: new Date(at(2).getTime() - 7 * 86400000),
        },
        state: { $ne: AlertState.ERROR },
        gap: { $exists: false },
        $or: [{ suppressed: { $ne: true } }, { state: AlertState.OK }],
      });
      expect(prior.maxTimeMS).toHaveBeenCalledWith(5000);
      expect(h.details.previousMap.get(h.key())?.fired).toBe(false);
    } finally {
      await h.client.close();
    }
  },
);
