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

import { at, messageHarness } from './observationFixtures';

describe('raw SQL number observations (synthetic)', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([[[]], [[{ value: null }]], [[{ value: NaN }]]])(
    'keeps a firing alert on missing/unusable result %j',
    async data => {
      const h = messageHarness({ number: true, grouped: false });
      h.prior();
      expect(await h.evaluate(data)).toEqual([
        expect.objectContaining({
          state: AlertState.ALERT,
          counts: 0,
          lastValues: [],
          fired: undefined,
        }),
      ]);
      expect(renderAlertTemplate).not.toHaveBeenCalled();
    },
  );

  it('records an empty new result as insufficient, without paging', async () => {
    const h = messageHarness({ number: true, grouped: false });
    h.details.alert.thresholdType = AlertThresholdType.BELOW;
    h.details.alert.threshold = 1;
    expect(await h.evaluate([])).toEqual([
      expect.objectContaining({
        state: AlertState.INSUFFICIENT_DATA,
        lastValues: [],
      }),
    ]);
    expect(renderAlertTemplate).not.toHaveBeenCalled();
  });

  it('resolves on an explicit measured zero', async () => {
    const h = messageHarness({ number: true, grouped: false });
    h.prior();
    expect(await h.evaluate([{ value: 0 }])).toEqual([
      expect.objectContaining({
        state: AlertState.OK,
        lastValues: [{ count: 0, startTime: at(1) }],
      }),
    ]);
    expect(renderAlertTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ state: AlertState.OK }),
    );
  });
});
