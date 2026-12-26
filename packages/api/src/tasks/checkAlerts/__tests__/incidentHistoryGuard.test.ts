import { AlertState } from '@/models/alert';
import { assertTileIncidentHistory } from '@/tasks/checkAlerts/historyPersistence';

describe('assertTileIncidentHistory', () => {
  it('stops a firing alert whose history may have been lost', () => {
    expect(() => assertTileIncidentHistory(AlertState.ALERT, [], [])).toThrow(
      'no persisted incident history',
    );
  });
  it('lets a firing alert evaluate again when its history can only have aged out', () => {
    expect(() =>
      assertTileIncidentHistory(AlertState.ALERT, [], [], true),
    ).not.toThrow();
  });
});
