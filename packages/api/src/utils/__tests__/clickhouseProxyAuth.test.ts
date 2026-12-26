import {
  stripClientClickHouseCredentialHeaders,
  stripClientClickHouseCredentialParams,
} from '@/utils/clickhouseProxyAuth';

describe('ClickHouse proxy credential inputs', () => {
  it('removes forwarded credential headers even when the stored password is empty', () => {
    const headers = {
      authorization: 'Basic injected',
      'x-clickhouse-user': 'other',
      'x-clickhouse-key': 'injected',
      cookie: 'connect.sid=fixture-session',
      'x-hyperdx-connection-id': 'owned-id',
    };

    stripClientClickHouseCredentialHeaders(headers);

    expect(headers).toEqual({ 'x-hyperdx-connection-id': 'owned-id' });
  });

  it('removes decoded, duplicate and mixed-case auth parameters but preserves query settings', () => {
    const params = new URLSearchParams(
      'us%65r=default&user=other&USER=third&password=x&PaSsWoRd=y&database=own&readonly=1',
    );

    stripClientClickHouseCredentialParams(params);

    expect(params.toString()).toBe('database=own&readonly=1');
  });
});
