import { bindExactReadTenant } from '@/controllers/sources';

describe('source exact-read tenant binding', () => {
  it('replaces caller authority with the server-owned team', () => {
    expect(
      bindExactReadTenant(
        {
          from: {
            databaseName: 'default',
            tableName: 'otel_logs',
            clicksecExactRead: 'event-id-v1',
            clicksecTeamId: '64b000000000000000000009',
          },
        },
        '64b000000000000000000001',
      ),
    ).toEqual({
      from: {
        databaseName: 'default',
        tableName: 'otel_logs',
        clicksecExactRead: 'event-id-v1',
        clicksecTeamId: '64b000000000000000000001',
      },
    });
  });

  it('removes caller tenant data from an ordinary source', () => {
    expect(
      bindExactReadTenant(
        {
          from: {
            databaseName: 'default',
            tableName: 'otel_logs',
            clicksecTeamId: '64b000000000000000000009',
          },
        },
        '64b000000000000000000001',
      ),
    ).toEqual({
      from: { databaseName: 'default', tableName: 'otel_logs' },
    });
  });
});
