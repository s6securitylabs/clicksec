import type http from 'node:http';

import { senderOf } from '@/utils/signInCaller';

const from = (
  remoteAddress: string | undefined,
  headers: http.IncomingHttpHeaders = {},
  proxies = 0,
) =>
  senderOf(
    { headers, socket: { remoteAddress } as http.IncomingMessage['socket'] },
    proxies,
  );

describe('the sender of a sign-in', () => {
  it('is the other end of the connection, whatever a caller claims', () => {
    expect(from('203.0.113.7')).toBe('203.0.113.7');
    expect(from('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(
      from('203.0.113.7', {
        'x-forwarded-for': '198.51.100.1',
        'x-real-ip': '198.51.100.1',
        'x-clicksec-peer': '198.51.100.1',
      }),
    ).toBe('203.0.113.7');
    expect(from(undefined)).toBe('unknown');
  });

  it('is what our web app says, when that runs on this machine', () => {
    for (const local of ['127.0.0.1', '::ffff:127.0.0.1', '::1'])
      expect(
        from(local, {
          'x-clicksec-peer': '::ffff:203.0.113.7',
          'x-forwarded-for': '198.51.100.1',
        }),
      ).toBe('203.0.113.7');
  });

  it('is what the proxies of this installation added, and no more', () => {
    const headers = {
      'x-clicksec-peer': '10.0.0.2',
      'x-forwarded-for': 'made-up, 198.51.100.1, 203.0.113.7',
    };
    expect(from('127.0.0.1', headers, 1)).toBe('203.0.113.7');
    expect(from('10.0.0.2', headers, 2)).toBe('198.51.100.1');
    // Nothing came through a proxy.
    expect(from('10.0.0.2', {}, 1)).toBe('10.0.0.2');
  });

  it('is one for all IPv6 addresses of a network', () => {
    const one = from('2001:db8:0:1::5');
    expect(one).toBe('2001:db8:0:1');
    expect(from('2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd')).toBe(one);
    expect(from('2001:db8:0:2::5')).not.toBe(one);
    expect(from('2001:db8::1')).toBe('2001:db8:0:0');
  });
});
