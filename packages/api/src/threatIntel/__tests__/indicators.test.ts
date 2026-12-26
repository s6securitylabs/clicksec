import {
  edlValue,
  type ExportIndicator,
  formatCsv,
  formatEdl,
  indicatorExpiry,
  ingestPages,
  isAllowlisted,
  isIndicatorAllowlisted,
  isPublicIp,
  mapMispAttribute,
  mapMispValue,
} from '@/threatIntel/indicators';

export const attribute = (value = '8.8.8.8') => ({
  type: 'ip-dst',
  value,
  timestamp: '1793000000',
  to_ids: true,
  event_id: '123',
  uuid: 'synthetic-attribute',
});

describe('MISP mapping', () => {
  it.each([
    ['ip-src', '8.8.8.8', 'ipv4', '8.8.8.8'],
    ['ip-dst', '2606:4700:4700:0:0:0:0:1111', 'ipv6', '2606:4700:4700::1111'],
    ['ip-dst', '8.8.8.9/24', 'cidr', '8.8.8.0/24'],
    ['ip-src', '2606:4700:4700::1111/48', 'cidr', '2606:4700:4700::/48'],
    ['ip-src|port', '8.8.8.8|443', 'ipv4', '8.8.8.8'],
    ['ip-dst|port', '2606:4700::1111|53', 'ipv6', '2606:4700::1111'],
    ['ip-dst|port', '[2606:4700::1111]|53', 'ipv6', '2606:4700::1111'],
    ['domain', 'EVIL.Example.', 'domain', 'evil.example'],
    ['hostname', 'host.EVIL.example', 'domain', 'host.evil.example'],
    ['domain|ip', 'EVIL.Example.|8.8.8.8', 'domain', 'evil.example'],
    [
      'url',
      'https://EVIL.example/path?a=1',
      'url',
      'https://EVIL.example/path?a=1',
    ],
    ['sha256', 'A'.repeat(64), 'sha256', 'a'.repeat(64)],
    ['filename|sha256', `bad.exe|${'B'.repeat(64)}`, 'sha256', 'b'.repeat(64)],
    ['filename|md5', `bad.exe|${'C'.repeat(32)}`, 'md5', 'c'.repeat(32)],
    ['filename|sha1', `bad.exe|${'D'.repeat(40)}`, 'sha1', 'd'.repeat(40)],
  ])('maps %s %s', (type, value, expectedType, expectedValue) => {
    expect(mapMispValue(type, value)).toEqual({
      type: expectedType,
      value: expectedValue,
    });
  });
  it.each([
    ['email-src', 'a@example.test'],
    ['uri', 'https://example.test'],
    ['ip-dst', '999.1.1.1'],
    ['ip-src', '8.8.8.8/33'],
    ['ip-src', '2606:4700::1/129'],
    ['ip-src', '8.8.8.8/-1'],
    ['ip-src', '8.8.8.8/'],
    ['ip-src', 'fe80::1%eth0'],
    ['ip-src|port', '8.8.8.8|bad'],
    ['ip-src|port', '8.8.8.8|65536'],
    ['ip-src|port', '8.8.8.8|0'],
    ['ip-src|port', '8.8.8.8|80|90'],
    ['domain', 'https://evil.example'],
    ['domain', '-evil.example'],
    ['domain', 'evil..example'],
    ['domain', 'evil.example\ninjected'],
    ['domain|ip', 'evil.example|bad'],
    ['sha256', 'a'.repeat(63)],
    ['md5', 'z'.repeat(32)],
    ['sha1', '0'.repeat(41)],
    ['filename|sha256', 'bad|hash'],
    ['filename|sha256', `|${'a'.repeat(64)}`],
    ['url', 'https://evil.example/a b'],
    ['url', 'ftp://evil.example'],
    ['url', 'https://user:password@evil.example'],
    ['url', 'https:evil.example:8443/path'],
    ['url', 'http:/evil.example:8080/path'],
    ['url', 'https:///evil.example:8443/path'],
    ['url', 'https://evil.example:8443\\some:9443/path'],
    ['url', 'https://evil.example/path\\file'],
  ])('skips invalid %s %s', (type, value) =>
    expect(mapMispValue(type, value)).toBeNull(),
  );

  it('uses timestamps, retention, event tags and conservative confidence', () => {
    const mapped = mapMispAttribute(
      {
        ...attribute(),
        first_seen: '2026-10-01T00:00:00Z',
        last_seen: '2026-10-10T00:00:00Z',
        Tag: [{ name: 'misp:confidence-level="high"' }],
        Event: {
          Tag: [{ name: 'confidence-level:low' }, { name: 'tlp:clear' }],
        },
      },
      'misp',
      30,
    );
    expect(mapped).toMatchObject({
      first_seen: '2026-10-01T00:00:00.000Z',
      last_seen: '2026-10-10T00:00:00.000Z',
      expires_at: '2026-11-09T00:00:00.000Z',
      confidence: 20,
      misp_event_id: '123',
      to_ids: true,
    });
    expect(mapped?.tags).toEqual([
      'confidence-level:low',
      'misp:confidence-level="high"',
      'tlp:clear',
    ]);
    expect(mapMispAttribute(attribute(), 'misp', 30)?.confidence).toBe(50);
    expect(mapMispAttribute(attribute(), 'misp', 30)?.last_seen).toBe(
      new Date(1793000000000).toISOString(),
    );
    expect(indicatorExpiry(Date.UTC(2026, 0, 31), 30)).toBe(
      Date.UTC(2026, 2, 2),
    );
  });
  it.each([false, 0, '0'])('skips non IDS attributes (%s)', to_ids => {
    expect(mapMispAttribute({ ...attribute(), to_ids }, 'misp', 30)).toBeNull();
  });
  it.each([
    {
      seen: { last_seen: '2026-10-10T00:00:00Z' },
      first: new Date(1793000000000).toISOString(),
      last: '2026-10-10T00:00:00.000Z',
      expiry: '2026-11-09T00:00:00.000Z',
    },
    {
      seen: { first_seen: '2026-11-01T00:00:00Z' },
      first: '2026-11-01T00:00:00.000Z',
      last: new Date(1793000000000).toISOString(),
      expiry: new Date(1793000000000 + 30 * 86400000).toISOString(),
    },
  ])(
    'falls back independently when only one seen timestamp is supplied',
    data => {
      expect(
        mapMispAttribute({ ...attribute(), ...data.seen }, 'misp', 30),
      ).toMatchObject({
        first_seen: data.first,
        last_seen: data.last,
        expires_at: data.expiry,
      });
    },
  );
  it.each([
    { deleted: true },
    { deleted: '1' },
    { timestamp: 'not-a-date' },
    { last_seen: 'invalid' },
    { first_seen: '2300-01-01' },
    { first_seen: '2026-10-11', last_seen: '2026-10-10' },
  ])('skips deleted or invalid dates %j', overrides => {
    expect(
      mapMispAttribute({ ...attribute(), ...overrides }, 'misp', 30),
    ).toBeNull();
  });
});

describe('public ranges and allowlist', () => {
  it.each([
    '0.1.2.3',
    '10.1.2.3',
    '100.64.1.1',
    '127.0.0.1',
    '169.254.1.2',
    '172.31.1.1',
    '192.168.1.1',
    '192.0.0.1',
    '192.0.2.5',
    '192.88.99.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.1.2.3',
    '240.1.1.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
    '100::1',
    'fc00::1',
    'fdff::1',
    'fe80::1',
    'febf::1',
    'fec0::1',
    'ff02::1',
    '2001:db8::1',
    '2001::1',
    '2002::1',
    '3fff::1',
    '8.0.0.0/7',
    '2000::/7',
    '192.0.0.0/8',
    '2001:d00::/24',
    'not-an-ip',
  ])('excludes %s, including overlapping CIDRs', value =>
    expect(isPublicIp(value)).toBe(false),
  );
  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '8.0.0.0/8',
    '8.8.8.8/32',
    '2606:4700:4700::1111',
    '2606:4700::/32',
  ])('admits %s', value => expect(isPublicIp(value)).toBe(true));
  it.each([
    ['8.8.8.8', ['8.8.8.0/24']],
    ['8.0.0.0/8', ['8.8.8.8']],
    ['2606:4700::1', ['2606:4700::/32']],
    ['2606:4700::/32', ['2606:4700::1']],
    ['sub.Example.test.', ['example.test']],
    ['example.test', ['EXAMPLE.TEST.']],
    ['::ffff:8.8.8.8', ['8.8.8.8']],
    ['::ffff:808:808', ['8.8.8.0/24']],
    ['::ffff:8.8.8.0/120', ['8.8.8.8']],
    ['8.8.8.8', ['::ffff:8.8.8.0/120']],
    ['::ffff:8.8.8.8', ['::/0']],
    ['::ffff:8.8.8.8', ['::ffff:0:0/95']],
    ['::/0', ['::ffff:8.8.8.8']],
    ['::ffff:0:0/95', ['::ffff:8.8.8.8']],
    ['8.8.8.8', ['::/0']],
    ['::/0', ['8.8.8.8']],
    ['::ffff:8.8.8.0/120', ['::ffff:0:0/95']],
    ['::ffff:0:0/95', ['8.8.8.8']],
  ])('allowlists %s', (value, allowlist) =>
    expect(isAllowlisted(value, allowlist)).toBe(true),
  );
  it('does not confuse sibling domains, other networks or address families', () => {
    expect(isAllowlisted('notexample.test', ['example.test'])).toBe(false);
    expect(isAllowlisted('8.8.8.8', ['1.1.1.0/24', '2606:4700::/32'])).toBe(
      false,
    );
  });
  it.each([
    'https://[::ffff:8.8.8.8]/path',
    'https://[::ffff:808:808]:8443/path',
  ])(
    'honours IPv4 allowlists for mapped URL hosts in EDL and CSV filtering (%s)',
    value => {
      const row = { type: 'url' as const, value };
      for (const allowlist of [
        ['8.8.8.8'],
        ['8.8.8.0/24'],
        ['::ffff:808:808'],
        ['::/0'],
        ['::ffff:0:0/95'],
      ]) {
        expect(isIndicatorAllowlisted(row, allowlist)).toBe(true);
        expect(edlValue('url', row, allowlist)).toBeNull();
      }
      expect(isIndicatorAllowlisted(row, ['1.1.1.1'])).toBe(false);
      expect(edlValue('url', row, ['1.1.1.1'])).not.toBeNull();
    },
  );
  it.each([
    { type: 'ipv6' as const, value: '::ffff:8.8.8.8' },
    { type: 'ipv6' as const, value: '::ffff:808:808' },
    { type: 'cidr' as const, value: '::ffff:8.8.8.0/120' },
  ])(
    'filters mapped IPv6 indicators and CIDRs before CSV formatting (%j)',
    row => {
      expect(isIndicatorAllowlisted(row, ['8.8.8.8'])).toBe(true);
      expect(isIndicatorAllowlisted(row, ['8.8.8.0/24'])).toBe(true);
      expect(isIndicatorAllowlisted(row, ['::/0'])).toBe(true);
      expect(isIndicatorAllowlisted(row, ['::ffff:0:0/95'])).toBe(true);
      expect(isIndicatorAllowlisted(row, ['1.1.1.1'])).toBe(false);
    },
  );
  it.each(['::/0', '::ffff:0:0/95'])(
    'removes mapped URL and IP rows from CSV for a broad IPv6 allowlist (%s)',
    allowed => {
      const rows: ExportIndicator[] = [
        { type: 'url' as const, value: 'https://[::ffff:8.8.8.8]/path' },
        { type: 'ipv6' as const, value: '::ffff:8.8.8.8' },
        { type: 'cidr' as const, value: '::ffff:8.8.8.0/120' },
      ].map(row => ({
        ...mapMispAttribute(attribute(), 'misp', 30)!,
        ...row,
        ingested_at: '2026-10-26T00:00:00Z',
      }));
      const selected = rows.filter(
        row => !isIndicatorAllowlisted(row, [allowed]),
      );
      expect(formatCsv(selected)).toBe(formatCsv([]));
    },
  );
});

describe('firewall formatting', () => {
  it.each([
    ['ip', 'ipv4', '8.8.8.8', '8.8.8.8'],
    ['ip', 'cidr', '8.8.8.9/24', '8.8.8.0/24'],
    ['ipv6', 'ipv6', '2606:4700::1', '2606:4700::1'],
    ['ipv6', 'cidr', '2606:4700::1/48', '2606:4700::/48'],
    ['domain', 'domain', 'EVIL.example.', 'evil.example'],
    [
      'url',
      'url',
      'https://EVIL.example:8443/path?a=1',
      'evil.example:8443/path?a=1',
    ],
    ['url', 'url', 'https://EVIL.example:443/path', 'evil.example:443/path'],
    ['url', 'url', 'http://EVIL.example:80/path', 'evil.example:80/path'],
    ['url', 'url', 'http://EVIL.example:8080/path', 'evil.example:8080/path'],
    ['url', 'url', 'HTTPS://EVIL.example:9443/path', 'evil.example:9443/path'],
    [
      'url',
      'url',
      'https://evil.example:8443/some%5Cpart:9443/path',
      'evil.example:8443/some%5Cpart:9443/path',
    ],
    ['url', 'url', 'http://EVIL.example./path#fragment', 'evil.example/path'],
  ] as const)('formats %s %s', (kind, type, value, expected) => {
    expect(formatEdl([edlValue(kind, { type, value }, [])!])).toBe(
      `${expected}\n`,
    );
  });
  it('deduplicates, sorts, and always ends with LF without headers', () => {
    expect(formatEdl(['b.test', 'a.test', 'b.test'])).toBe('a.test\nb.test\n');
    expect(formatEdl([])).toBe('\n');
  });
  it.each([
    'https://evil.example:8443\\some:9443/path',
    'https://evil.example/path\\file',
  ])(
    'rejects backslashes before URL parsing or firewall formatting (%s)',
    value => {
      expect(mapMispValue('url', value)).toBeNull();
      expect(edlValue('url', { type: 'url', value }, [])).toBeNull();
    },
  );
  it('refuses invalid, private, wrong-family, oversized and allowlisted output', () => {
    expect(edlValue('ip', { type: 'ipv4', value: '10.1.1.1' }, [])).toBeNull();
    expect(
      edlValue('ip', { type: 'ipv6', value: '2606:4700::1' }, []),
    ).toBeNull();
    expect(
      edlValue('domain', { type: 'domain', value: 'bad/value' }, []),
    ).toBeNull();
    expect(
      edlValue(
        'url',
        { type: 'url', value: `https://bad.example/${'a'.repeat(2048)}` },
        [],
      ),
    ).toBeNull();
    expect(
      edlValue('url', { type: 'url', value: 'https://bad.example/a\nb' }, []),
    ).toBeNull();
    expect(
      edlValue('url', { type: 'url', value: 'https://sub.good.test/path' }, [
        'good.test',
      ]),
    ).toBeNull();
    expect(
      edlValue('url', { type: 'url', value: 'https://8.8.8.8/path' }, [
        '8.8.8.0/24',
      ]),
    ).toBeNull();
  });
  it.each(['=SUM(1,2)', '+cmd', '-cmd', '@cmd', '\tcmd', '\rcmd'])(
    'neutralises CSV %j and escapes commas/quotes/CRLF',
    value => {
      const row: ExportIndicator = {
        ...mapMispAttribute(attribute(), 'misp', 30)!,
        value,
        source: 'a,"b"\r\nc',
        ingested_at: '2026-10-26T00:00:00Z',
      };
      const csv = formatCsv([row]);
      expect(csv).toContain(`"'${value}"`);
      expect(csv).toContain('"a,""b""\r\nc"');
      expect(
        csv.startsWith(
          'value,type,source,confidence,first_seen,last_seen,expires_at\r\n',
        ),
      ).toBe(true);
      expect(csv.endsWith('\r\n')).toBe(true);
    },
  );
});

describe('pagination', () => {
  it('continues past filtered metadata pages until native count zero', async () => {
    const fetchPage = jest
      .fn()
      .mockResolvedValueOnce({ attributes: [], resultCount: 2 })
      .mockResolvedValueOnce({ attributes: [attribute()], resultCount: 1 })
      .mockResolvedValueOnce({ attributes: [], resultCount: 0 });
    const write = jest.fn().mockResolvedValue(undefined);
    expect(
      await ingestPages({
        pageSize: 2,
        maxIndicators: 20,
        fetchPage,
        map: a => mapMispAttribute(a, 'misp', 30),
        write,
      }),
    ).toEqual({ pages: 3, examined: 1, inserted: 1, skipped: 0 });
    expect(fetchPage.mock.calls).toEqual([
      [1, 2],
      [2, 2],
      [3, 2],
    ]);
    expect(write).toHaveBeenCalledTimes(1);
  });
  it.each([1000, undefined])(
    'bounds empty metadata pages with native count %s',
    async resultCount => {
      let requests = 0;
      const fetchPage = jest.fn(async () => {
        if (++requests > 101) throw new Error('Requested page bound exceeded');
        return { attributes: [], resultCount };
      });
      const map = jest.fn();
      const write = jest.fn();
      expect(
        await ingestPages({
          pageSize: 1000,
          maxIndicators: 100000,
          fetchPage,
          map,
          write,
        }),
      ).toEqual({ pages: 101, examined: 0, inserted: 0, skipped: 0 });
      expect(fetchPage.mock.calls).toEqual(
        Array.from({ length: 101 }, (_, i) => [i + 1, 1000]),
      );
      expect(map).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );
  it('caps examined metadata attributes including skips after a filtered page', async () => {
    const fetchPage = jest
      .fn()
      .mockResolvedValueOnce({ attributes: [], resultCount: 2 })
      .mockResolvedValueOnce({
        attributes: [{ type: 'unknown' }, attribute()],
        resultCount: 2,
      })
      .mockResolvedValue({
        attributes: [attribute(), attribute()],
        resultCount: 2,
      });
    const write = jest.fn().mockResolvedValue(undefined);
    expect(
      await ingestPages({
        pageSize: 2,
        maxIndicators: 3,
        fetchPage,
        map: a => mapMispAttribute(a, 'misp', 30),
        write,
      }),
    ).toEqual({ pages: 3, examined: 3, inserted: 2, skipped: 1 });
    expect(fetchPage.mock.calls).toEqual([
      [1, 2],
      [2, 2],
      [3, 2],
    ]);
    expect(write.mock.calls.map(call => call[0].length)).toEqual([1, 1]);
  });
  it('continues through a nonempty short page and stops at an empty page', async () => {
    const fetchPage = jest
      .fn()
      .mockResolvedValueOnce([attribute(), attribute()])
      .mockResolvedValueOnce([attribute()])
      .mockResolvedValueOnce([]);
    const write = jest.fn().mockResolvedValue(undefined);
    expect(
      await ingestPages({
        pageSize: 2,
        maxIndicators: 100,
        fetchPage,
        map: a => mapMispAttribute(a, 'misp', 30),
        write,
      }),
    ).toEqual({ pages: 3, examined: 3, inserted: 3, skipped: 0 });
    expect(fetchPage.mock.calls).toEqual([
      [1, 2],
      [2, 2],
      [3, 2],
    ]);
    expect(write.mock.calls.map(call => call[0].length)).toEqual([2, 1]);
  });
  it('continues after a short page of skipped attributes', async () => {
    const fetchPage = jest
      .fn()
      .mockResolvedValueOnce([{ type: 'unknown' }])
      .mockResolvedValueOnce([attribute(), attribute()])
      .mockResolvedValueOnce([]);
    const write = jest.fn().mockResolvedValue(undefined);
    expect(
      await ingestPages({
        pageSize: 2,
        maxIndicators: 20,
        fetchPage,
        map: a => mapMispAttribute(a, 'misp', 30),
        write,
      }),
    ).toEqual({ pages: 3, examined: 3, inserted: 2, skipped: 1 });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toHaveLength(2);
  });
  it.each([true, false])(
    'bounds repeated tiny pages independently of examined attributes (valid=%s)',
    async valid => {
      let requests = 0;
      const fetchPage = jest.fn(async () => {
        if (++requests > 101) throw new Error('Requested page bound exceeded');
        return [valid ? attribute() : { type: 'unknown' }];
      });
      const write = jest.fn().mockResolvedValue(undefined);
      expect(
        await ingestPages({
          pageSize: 1000,
          maxIndicators: 100000,
          fetchPage,
          map: a => mapMispAttribute(a, 'misp', 30),
          write,
        }),
      ).toEqual({
        pages: 101,
        examined: 101,
        inserted: valid ? 101 : 0,
        skipped: valid ? 0 : 101,
      });
      expect(fetchPage.mock.calls).toEqual(
        Array.from({ length: 101 }, (_, i) => [i + 1, 1000]),
      );
      expect(write).toHaveBeenCalledTimes(valid ? 101 : 0);
    },
  );
  it('stops on an initially empty page without mapping or writing', async () => {
    const fetchPage = jest.fn().mockResolvedValue([]);
    const map = jest.fn();
    const write = jest.fn();
    expect(
      await ingestPages({
        pageSize: 1000,
        maxIndicators: 100000,
        fetchPage,
        map,
        write,
      }),
    ).toEqual({ pages: 1, examined: 0, inserted: 0, skipped: 0 });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(map).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
  it('honours a smaller examined cap without shrinking the requested page size', async () => {
    const fetchPage = jest
      .fn()
      .mockResolvedValue([
        attribute(),
        { type: 'unknown' },
        attribute(),
        attribute(),
      ]);
    const write = jest.fn().mockResolvedValue(undefined);
    expect(
      await ingestPages({
        pageSize: 1000,
        maxIndicators: 3,
        fetchPage,
        map: a => mapMispAttribute(a, 'misp', 30),
        write,
      }),
    ).toEqual({ pages: 1, examined: 3, inserted: 2, skipped: 1 });
    expect(fetchPage.mock.calls).toEqual([[1, 1000]]);
    expect(write.mock.calls[0][0]).toHaveLength(2);
  });
  it('caps examined attributes including skips, preserving fixed page offsets', async () => {
    const fetchPage = jest
      .fn()
      .mockResolvedValue([attribute(), { type: 'unknown' }]);
    const write = jest.fn().mockResolvedValue(undefined);
    expect(
      await ingestPages({
        pageSize: 2,
        maxIndicators: 3,
        fetchPage,
        map: a => mapMispAttribute(a, 'misp', 30),
        write,
      }),
    ).toEqual({ pages: 2, examined: 3, inserted: 2, skipped: 1 });
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });
});

describe('a source that counts one too many', () => {
  const run = async (startPage: number) => {
    const fetched: number[] = [];
    const progress = { nextPage: startPage, wrapped: false };
    const stats = await ingestPages({
      pageSize: 1000,
      maxIndicators: 500000,
      startPage,
      progress,
      fetchPage: async page => {
        fetched.push(page);
        // Full pages report 1001, which the client discards as impossible.
        return page <= 2
          ? { attributes: Array(1000).fill({}), resultCount: undefined }
          : { attributes: [], resultCount: 1 };
      },
      map: () => null,
      write: async () => {},
    });
    return { fetched, progress, stats };
  };
  it('stops at the first empty page and restarts from page 1 next time', async () => {
    const { fetched, progress, stats } = await run(1);
    expect(fetched).toEqual([1, 2, 3]);
    expect(progress.nextPage).toBe(1);
    expect(stats.examined).toBe(2000);
  });
  it('recovers in one run from a cursor saved past the end', async () => {
    const { fetched, progress, stats } = await run(502);
    expect(fetched).toEqual([502, 1, 2, 3]);
    expect(progress.nextPage).toBe(1);
    expect(stats.examined).toBe(2000);
  });
});

describe('resuming across bounded runs', () => {
  const pageOf = (count: number) => ({
    attributes: Array.from({ length: count }, () => attribute()),
    resultCount: count,
  });
  // A source of `total` full pages followed by a native end.
  const source = (total: number) =>
    jest.fn(async (page: number) =>
      page <= total ? pageOf(2) : { attributes: [], resultCount: 0 },
    );
  const run = (
    fetchPage: ReturnType<typeof source>,
    startPage: number,
    maxIndicators = 6,
  ) => {
    const progress = { nextPage: 0, wrapped: false };
    return ingestPages({
      pageSize: 2,
      maxIndicators,
      fetchPage,
      map: a => mapMispAttribute(a, 'misp', 30),
      write: jest.fn().mockResolvedValue(undefined),
      startPage,
      progress,
    }).then(stats => ({ stats, progress }));
  };

  it('starts at the saved page and records where the bound stopped it', async () => {
    const fetchPage = source(10);
    const { progress } = await run(fetchPage, 4);
    expect(fetchPage.mock.calls.map(([page]) => page)).toEqual([4, 5, 6]);
    expect(progress).toEqual({ nextPage: 7, wrapped: false });
  });

  it('cycles through a source larger than one run', async () => {
    const fetchPage = source(5);
    const seen: number[] = [];
    let next = 1;
    for (let i = 0; i < 3; i++) {
      fetchPage.mockClear();
      const { progress } = await run(fetchPage, next);
      seen.push(...fetchPage.mock.calls.map(([page]) => page));
      next = progress.nextPage;
    }
    // Every page of the source is read, and the end (page 6) wraps back to
    // page 1. Each run examines at most three full pages.
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 1, 2, 3, 4]);
    expect(next).toBe(5);
  });

  it('wraps at the end and stops before rereading the starting page', async () => {
    const fetchPage = source(3);
    const { progress } = await run(fetchPage, 3, 100);
    expect(fetchPage.mock.calls.map(([page]) => page)).toEqual([3, 4, 1, 2]);
    expect(progress).toEqual({ nextPage: 3, wrapped: true });
  });

  it('starts again at page 1 after reaching the end from page 1', async () => {
    const fetchPage = source(2);
    const { progress } = await run(fetchPage, 1, 100);
    expect(fetchPage.mock.calls.map(([page]) => page)).toEqual([1, 2, 3]);
    expect(progress).toEqual({ nextPage: 1, wrapped: false });
  });

  it('rereads a page that the cap cut short', async () => {
    const fetchPage = source(10);
    const { progress } = await run(fetchPage, 1, 5);
    expect(fetchPage.mock.calls.map(([page]) => page)).toEqual([1, 2, 3]);
    expect(progress.nextPage).toBe(3);
  });

  it('keeps the progress of a failed run so the failed page is retried', async () => {
    const fetchPage = source(10);
    const progress = { nextPage: 0, wrapped: false };
    let writes = 0;
    await expect(
      ingestPages({
        pageSize: 2,
        maxIndicators: 100,
        fetchPage,
        map: a => mapMispAttribute(a, 'misp', 30),
        write: async () => {
          if (++writes === 3) throw new Error('synthetic write failure');
        },
        startPage: 4,
        progress,
      }),
    ).rejects.toThrow('synthetic write failure');
    // Pages 4 and 5 were written; page 6 failed and is next.
    expect(progress).toEqual({ nextPage: 6, wrapped: false });
  });

  it('starts over when a resumed run finds only pages without a usable count', async () => {
    const fetchPage = jest.fn(async () => ({
      attributes: [],
      resultCount: undefined,
    }));
    const { progress } = await run(
      fetchPage as unknown as ReturnType<typeof source>,
      40,
    );
    expect(progress.nextPage).toBe(1);
  });

  it('ignores a nonsensical start page', async () => {
    const fetchPage = source(10);
    await run(fetchPage, 0);
    expect(fetchPage.mock.calls[0][0]).toBe(1);
  });
});

describe('snapshot feeds', () => {
  const seenAt = Date.UTC(2026, 11, 23);
  const map = (overrides: object, events = ['123']) =>
    mapMispAttribute({ ...attribute(), ...overrides }, 'misp', 30, {
      events: new Set(events),
      seenAt,
    });
  it('counts a listed entry as seen now, whatever MISP says', () => {
    expect(map({ timestamp: '1500000000' })).toMatchObject({
      first_seen: new Date(1500000000000).toISOString(),
      last_seen: new Date(seenAt).toISOString(),
      expires_at: new Date(seenAt + 30 * 86400000).toISOString(),
    });
  });
  it.each([{ event_id: '124' }, { event_id: undefined }, { event_id: '0123' }])(
    'keeps age-based expiry outside the named events: %j',
    overrides => {
      expect(map(overrides)).toEqual(
        mapMispAttribute({ ...attribute(), ...overrides }, 'misp', 30),
      );
    },
  );
  it.each([
    { timestamp: 'not-a-date' },
    { last_seen: 'invalid' },
    { first_seen: '2026-10-11', last_seen: '2026-10-10' },
  ])('still skips invalid dates %j', overrides => {
    expect(map(overrides)).toBeNull();
  });
});

describe('pass boundaries', () => {
  const run = async (startPage: number, maxIndicators: number, pages = 3) => {
    const log: string[] = [];
    await ingestPages({
      pageSize: 2,
      maxIndicators,
      startPage,
      fetchPage: async page => {
        log.push(String(page));
        return page <= pages
          ? { attributes: [attribute(), attribute()], resultCount: 2 }
          : { attributes: [], resultCount: 0 };
      },
      map: () => null,
      write: async () => {},
      onStart: async () => {
        log.push('start');
      },
      onEnd: async () => {
        log.push('end');
      },
    });
    return log.join(' ');
  };
  it('reports the start and the confirmed end', async () => {
    expect(await run(1, 100)).toBe('start 1 2 3 4 end');
  });
  it('reports a new start after wrapping, without an end it did not reach', async () => {
    expect(await run(3, 100)).toBe('3 4 end start 1 2');
  });
  it('reports no end when a bound stops the run', async () => {
    expect(await run(1, 4)).toBe('start 1 2');
  });
  it('reports no end when result counts are missing', async () => {
    const onEnd = jest.fn();
    await ingestPages({
      pageSize: 2,
      maxIndicators: 4,
      fetchPage: async () => ({ attributes: [], resultCount: undefined }),
      map: () => null,
      write: async () => {},
      onEnd,
    });
    expect(onEnd).not.toHaveBeenCalled();
  });
});
