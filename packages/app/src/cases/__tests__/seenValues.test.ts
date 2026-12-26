import { SourceSchema } from '@hyperdx/common-utils/dist/types';

import type { TimelineEntry } from '@/cases/api';
import { getSeenSearch, getSeenValues } from '@/cases/seenValues';

const entry = (
  eventId: string,
  user: string,
  over: Partial<TimelineEntry> = {},
): TimelineEntry => ({
  available: true,
  sourceId: 's',
  eventId,
  observedAt: '2026-10-06T10:00:00.000Z',
  note: null,
  addedAt: '2026-10-06T12:00:00.000Z',
  event: { LogAttributes: { 'user.name': user } },
  provenance: {
    sourceSnapshot: {
      connectionId: 'c',
      databaseName: 'd',
      tableName: 't',
      kind: 'log',
    },
  },
  ...over,
});

const source = (tableName = 't') =>
  SourceSchema.parse({
    id: 's',
    name: 'Logs',
    kind: 'log',
    connection: 'c',
    timestampValueExpression: 'Timestamp',
    defaultTableSelectExpression: 'Body',
    from: { databaseName: 'd', tableName },
  });

it('counts loaded events only, most frequent value first', () => {
  const [users, ...others] = getSeenValues([
    entry('1', 'a'),
    entry('2', 'b'),
    entry('3', 'b'),
    entry('4', 'hidden', { available: false }),
  ]);
  expect(others).toEqual([]);
  expect(users.label).toBe('user.name');
  expect(users.values.map(({ value }) => value)).toEqual(['b', 'a']);
});

it('searches from just before the first event to just after the last', () => {
  const [{ values }] = getSeenValues([
    entry('1', 'a'),
    entry('2', 'a', { observedAt: '2026-10-06T11:00:00.000Z' }),
  ]);
  const search = getSeenSearch(values[0], [source()]);
  const params = new URL(search?.href ?? '', 'http://test').searchParams;
  expect(params.get('source')).toBe('s');
  expect(params.get('from')).toBe(
    String(Date.parse('2026-10-06T09:55:00.000Z')),
  );
  expect(params.get('to')).toBe(String(Date.parse('2026-10-06T11:05:00.000Z')));
  expect(params.get('where')).toBe("`LogAttributes`['user.name'] = 'a'");
});

it('offers no search when the source is gone or changed, or without a time', () => {
  const [{ values }] = getSeenValues([entry('1', 'a')]);
  expect(getSeenSearch(values[0], [])).toBeUndefined();
  expect(getSeenSearch(values[0], [source('other')])).toBeUndefined();
  const [{ values: noTime }] = getSeenValues([
    entry('1', 'a', { observedAt: null }),
  ]);
  expect(getSeenSearch(noTime[0], [source()])).toBeUndefined();
});
