import Alert, { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';

it('repeated budget failures upsert ERROR evidence without rewriting firing state or creating normal zero history', async () => {
  const alertWrite = jest
    .spyOn(Alert, 'updateOne')
    .mockImplementation((...args: any[]) => {
      return Promise.resolve({}) as any;
    });
  const historyWrite = jest
    .spyOn(AlertHistory, 'updateOne')
    .mockResolvedValue({} as any);
  const provider = new DefaultAlertProvider();
  const at = new Date('2026-10-31T00:00:00Z');
  const errors = [
    {
      type: 'QUERY_ERROR',
      message: 'Alert search budget exceeded',
      timestamp: at,
    },
  ] as any;
  try {
    for (let i = 0; i < 3; i++)
      await provider.recordAlertErrors('000000000000000000000001', errors, at);
    expect(alertWrite).toHaveBeenCalledTimes(3);
    for (const call of alertWrite.mock.calls)
      expect(call[1]).toEqual({ $set: { executionErrors: errors } });
    expect(historyWrite).toHaveBeenCalledTimes(3);
    const first = historyWrite.mock.calls[0];
    expect(first[0]).toMatchObject({ createdAt: at, state: AlertState.ERROR });
    expect(first[1]).toEqual({
      $set: { errors },
      $setOnInsert: { counts: 0, lastValues: [] },
    });
    expect(first[2]).toEqual({ upsert: true });
    expect(historyWrite.mock.calls[1][0]).toEqual(first[0]);
    expect(historyWrite.mock.calls[2][0]).toEqual(first[0]);
  } finally {
    alertWrite.mockRestore();
    historyWrite.mockRestore();
  }
});
