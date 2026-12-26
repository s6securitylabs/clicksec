import { checkedEvidenceTime } from '@/controllers/caseEvidenceTime';

const source = {
  connectionId: 'owned-connection',
  databaseName: 'owned-database',
  tableName: 'otel_logs',
  kind: 'log',
  timestampValueExpression: 'Timestamp',
};

it('derives UTC time from the checked row, retaining ClickHouse nanosecond input at Date precision', () => {
  expect(
    checkedEvidenceTime(
      { Timestamp: '2026-10-07 10:04:05.123456789' },
      source,
    )?.toISOString(),
  ).toBe('2026-10-07T10:04:05.123Z');
});

it.each([
  ['otel_logs', 'log', 'Timestamp'],
  ['otel_traces', 'trace', 'Timestamp'],
  ['otel_metrics_gauge', 'metric', 'TimeUnix'],
  ['otel_metrics_sum', 'metric', 'TimeUnix'],
  ['otel_metrics_histogram', 'metric', 'TimeUnix'],
  ['otel_metrics_exponential_histogram', 'metric', 'TimeUnix'],
  ['otel_metrics_summary', 'metric', 'TimeUnix'],
])(
  'reads the admitted %s native time column for older source snapshots',
  (tableName, kind, column) => {
    expect(
      checkedEvidenceTime(
        { [column]: '2026-10-07T10:04:05.123Z' },
        { ...source, tableName, kind, timestampValueExpression: undefined },
      )?.toISOString(),
    ).toBe('2026-10-07T10:04:05.123Z');
  },
);

it.each(['event_time', '`event.time`', '"event.time"'])(
  'reads only the owned direct timestamp column %s',
  timestampValueExpression => {
    const column = timestampValueExpression.includes('.')
      ? 'event.time'
      : 'event_time';
    expect(
      checkedEvidenceTime(
        {
          [column]: '2026-10-07T12:04:05+02:00',
          Timestamp: '2000-01-01T00:00:00Z',
        },
        { ...source, timestampValueExpression },
      )?.toISOString(),
    ).toBe('2026-10-07T10:04:05.000Z');
  },
);

it.each([
  undefined,
  null,
  42,
  'not a timestamp',
  '2026-02-30T10:04:05Z',
  '2026-10-07T24:00:00Z',
  '2026-10-07T10:04:60Z',
  '2026-10-07T10:04:05+24:00',
  '2026-10-07T10:04:05.1234567890Z',
])(
  'keeps malformed, absent or ambiguous checked time unknown: %p',
  Timestamp => {
    expect(checkedEvidenceTime({ Timestamp }, source)).toBeNull();
  },
);

it('does not evaluate SQL expressions, infer unowned clocks or read inherited properties', () => {
  const row = { Timestamp: '2026-10-07T10:04:05Z' };
  expect(
    checkedEvidenceTime(row, { ...source, timestampValueExpression: 'now()' }),
  ).toBeNull();
  expect(checkedEvidenceTime(row, undefined)).toBeNull();
  expect(
    checkedEvidenceTime(row, {
      ...source,
      tableName: 'unknown',
      timestampValueExpression: undefined,
    }),
  ).toBeNull();
  expect(checkedEvidenceTime(Object.create(row), source)).toBeNull();
});
