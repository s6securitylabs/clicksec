import { getClicksecManagedReadBinding } from '@/services/clicksecManagedReadBinding';
import DefaultAlertProvider from '@/tasks/checkAlerts/providers/default';
import { AlertBudgetClickhouseClient } from '@/tasks/checkAlerts/searchBudget';
jest.mock('@/services/clicksecManagedReadBinding', () => ({
  ...jest.requireActual('@/services/clicksecManagedReadBinding'),
  getClicksecManagedReadBinding: jest.fn(),
}));
it.each([false, true])(
  'all alert connections use the budget boundary (managed=%s)',
  async managed => {
    const binding = {
      connectionId: '000000000000000000000002',
      database: 'db',
      host: 'http://127.0.0.1:1',
      username: 'reader',
      password: '',
    };
    jest
      .mocked(getClicksecManagedReadBinding)
      .mockResolvedValue(managed ? (binding as any) : undefined);
    const client = await new DefaultAlertProvider().getClickHouseClient(
      {
        id: binding.connectionId,
        _id: binding.connectionId,
        team: '000000000000000000000001',
        host: binding.host,
        username: 'reader',
        password: '',
      } as any,
      undefined,
      ['db'],
    );
    try {
      expect(client).toBeInstanceOf(AlertBudgetClickhouseClient);
    } finally {
      await client.close();
    }
  },
);
