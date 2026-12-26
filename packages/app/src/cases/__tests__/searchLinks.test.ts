import {
  caseSearchUrl,
  evidenceIdentity,
  findingQueryUrl,
  searchContextFromUrl,
} from '@/cases/searchLinks';

it('reopens a saved finding query without adding an invented entity condition', () => {
  const url = new URL(
    findingQueryUrl('owned-source', {
      from: 1000,
      to: 2000,
      where: 'denied',
      whereLanguage: 'lucene',
      filters: '[]',
      select: 'Body',
    })!,
    'http://test',
  );
  expect(url.pathname).toBe('/search');
  expect(url.searchParams.get('source')).toBe('owned-source');
  expect(url.searchParams.get('where')).toBe('denied');
  expect(url.searchParams.get('whereLanguage')).toBe('lucene');
  expect(url.searchParams.get('from')).toBe('1000');
  expect(url.searchParams.get('filters')).toBe('[]');
  expect(url.searchParams.get('select')).toBe('Body');
});

it('serializes source, bounded time, SQL escaping and existing filters', () => {
  const context = {
    from: 1000,
    to: 2000,
    where: "ServiceName = 'api'",
    whereLanguage: 'sql' as const,
    filters: '[{"type":"sql","condition":"SeverityNumber > 4"}]',
    select: 'Body',
  };
  const url = new URL(
    caseSearchUrl({
      sourceId: 'source-a',
      field: 'user.name',
      value: "o'reilly\\x",
      context,
    })!,
    'http://test',
  );
  expect(url.searchParams.get('source')).toBe('source-a');
  expect(url.searchParams.get('from')).toBe('1000');
  expect(url.searchParams.get('to')).toBe('2000');
  expect(url.searchParams.get('where')).toBe(
    "(ServiceName = 'api') AND (`user.name` = 'o\\'reilly\\\\x')",
  );
  expect(url.searchParams.get('filters')).toBe(context.filters);
  expect(url.searchParams.has('q')).toBe(false);
});

it('keeps Lucene predicate escaping and switches source without copying incompatible filters', () => {
  const context = {
    from: 1000,
    to: 2000,
    where: 'error',
    whereLanguage: 'lucene' as const,
    filters: '[]',
    select: 'Body',
  };
  const url = new URL(
    caseSearchUrl({
      sourceId: 'trace-source',
      field: 'TraceId',
      value: 'a"b\\c',
      context,
      originalSourceId: 'log-source',
    })!,
    'http://test',
  );
  expect(url.searchParams.get('where')).toBe('TraceId:"a\\"b\\\\c"');
  expect(url.searchParams.get('whereLanguage')).toBe('lucene');
  expect(url.searchParams.has('filters')).toBe(false);
});

it('captures only bounded search context and rejects incomplete or oversized windows', () => {
  expect(
    searchContextFromUrl('?from=1000&to=2000&where=x&whereLanguage=sql'),
  ).toMatchObject({ from: 1000, to: 2000, where: 'x' });
  expect(searchContextFromUrl('?from=1000')).toBeUndefined();
  expect(searchContextFromUrl('?from=0&to=999999999999')).toBeUndefined();
});

it('does not invent stable IDs for legacy rows', () => {
  expect(
    evidenceIdentity({ Body: 'legacy', TraceId: 'trace' }),
  ).toBeUndefined();
  expect(
    evidenceIdentity({
      LogAttributes: {
        'clicksec.event_id': 'stable',
        'clicksec.event_id_version': 'clicksec.event-id.v1',
      },
    }),
  ).toEqual('stable');
});

it('accepts explicitly stamped transport v0 logs and spans without guessing other versions', () => {
  for (const attributes of ['LogAttributes', 'SpanAttributes']) {
    expect(
      evidenceIdentity({
        [attributes]: {
          'clicksec.event_id': 'transport',
          'clicksec.event_id_version': 'clicksec.transport-id.v0',
        },
      }),
    ).toBe('transport');
    expect(
      evidenceIdentity({
        [attributes]: {
          'clicksec.event_id': 'unknown',
          'clicksec.event_id_version': 'clicksec.transport-id.v1',
        },
      }),
    ).toBeUndefined();
  }
});

it.each([undefined, null, '', 'not-a-time'])(
  'withholds related-event links without checked time or saved context (%s)',
  observedAt => {
    expect(
      caseSearchUrl({
        sourceId: 'owned-hot-source',
        originalSourceId: 'owned-hot-source',
        field: 'ServiceName',
        value: 'api',
        observedAt,
      }),
    ).toBeUndefined();
  },
);

it('centres an unsaved pivot on the known evidence time', () => {
  const observedAt = '2026-09-09T10:00:00.000Z';
  const url = new URL(
    caseSearchUrl({
      sourceId: 'owned-hot-source',
      field: 'ServiceName',
      value: 'api',
      observedAt,
    })!,
    'http://test',
  );
  expect(url.searchParams.get('from')).toBe(
    String(Date.parse(observedAt) - 300000),
  );
  expect(url.searchParams.get('to')).toBe(
    String(Date.parse(observedAt) + 300000),
  );
  expect(url.searchParams.get('where')).toBe("`ServiceName` = 'api'");
});

it('retains the saved window when evidence time is unknown', () => {
  const url = new URL(
    caseSearchUrl({
      sourceId: 'owned-hot-source',
      field: 'ServiceName',
      value: 'api',
      observedAt: null,
      context: {
        from: 1000,
        to: 2000,
        where: 'error',
        whereLanguage: 'lucene',
      },
    })!,
    'http://test',
  );
  expect(url.searchParams.get('from')).toBe('1000');
  expect(url.searchParams.get('to')).toBe('2000');
  expect(url.searchParams.get('where')).toBe('(error) AND (ServiceName:"api")');
});

it('admits core log identities only with the matching exact-read source binding', () => {
  const row = {
    __clicksec_event_id: 'owned-core-event',
    __clicksec_identity_version: 'clicksec.core-log-id.v1',
  };
  const from = {
    databaseName: 'owned',
    tableName: 'otel_logs',
    clicksecExactRead: 'event-id-v1',
  };
  expect(Reflect.apply(evidenceIdentity, null, [row, from])).toBe(
    'owned-core-event',
  );
  for (const unavailable of [
    undefined,
    { ...from, tableName: 'other' },
    { ...from, clicksecExactRead: undefined },
    { ...from, clicksecExactRead: 'transport-id-v0' },
  ])
    expect(
      Reflect.apply(evidenceIdentity, null, [row, unavailable]),
    ).toBeUndefined();
  expect(
    Reflect.apply(evidenceIdentity, null, [
      { ...row, __clicksec_identity_version: 'forged' },
      from,
    ]),
  ).toBeUndefined();
  expect(
    Reflect.apply(evidenceIdentity, null, [
      { ...row, SpanAttributes: {} },
      from,
    ]),
  ).toBeUndefined();
});
