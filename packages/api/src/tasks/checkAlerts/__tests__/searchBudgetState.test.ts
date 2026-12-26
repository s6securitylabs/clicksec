import { AlertState } from '@/models/alert';
import { processAlert } from '@/tasks/checkAlerts';

import { at, observationHarness } from './observationFixtures';

it.each([158, 307, 159, 202])(
  'preserves firing and normal state on native budget failure %s',
  async code => {
    for (const state of [AlertState.ALERT, AlertState.OK]) {
      const h = observationHarness({ number: true, grouped: false });
      h.details.alert.state = state;
      h.prior(state, state === AlertState.ALERT);
      const before = [...h.details.previousMap.entries()];
      h.query.mockRejectedValue(
        Object.assign(new Error('Alert search budget exceeded'), {
          code: String(code),
        }),
      );
      try {
        await processAlert(
          at(1),
          h.details,
          h.client,
          'synthetic',
          h.provider,
          new Map(),
        );
        expect(h.provider.recordAlertErrors).toHaveBeenCalledTimes(1);
        expect(h.provider.updateAlertState).not.toHaveBeenCalled();
        expect(h.details.alert.state).toBe(state);
        expect([...h.details.previousMap.entries()]).toEqual(before);
      } finally {
        await h.client.close();
      }
    }
  },
);
