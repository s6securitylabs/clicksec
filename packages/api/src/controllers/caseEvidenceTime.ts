import type { ICaseEvidence } from '@/models/case';

const nativeClock = new Map([
  ['otel_logs', { kind: 'log', column: 'Timestamp' }],
  ['otel_traces', { kind: 'trace', column: 'Timestamp' }],
  ...[
    'otel_metrics_gauge',
    'otel_metrics_sum',
    'otel_metrics_histogram',
    'otel_metrics_exponential_histogram',
    'otel_metrics_summary',
  ].map(table => [table, { kind: 'metric', column: 'TimeUnix' }] as const),
]);

function directClock(snapshot: ICaseEvidence['sourceSnapshot']) {
  if (!snapshot) return undefined;
  const expression = snapshot.timestampValueExpression;
  if (expression == null) {
    const native = nativeClock.get(snapshot.tableName);
    return native?.kind === snapshot.kind ? native.column : undefined;
  }
  if (/^[a-zA-Z_][a-zA-Z0-9_]{0,511}$/.test(expression)) return expression;
  if (/^`(?:[^`]|``){1,512}`$/.test(expression))
    return expression.slice(1, -1).replaceAll('``', '`');
  if (/^"(?:[^"]|""){1,512}"$/.test(expression))
    return expression.slice(1, -1).replaceAll('""', '"');
  return undefined;
}

/** Native ClickHouse JSON may omit a UTC suffix. Validate calendar and clock
 * fields before Date parsing, which otherwise normalizes invalid dates. */
function checkedTimestamp(value: unknown): Date | null {
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? new Date(value) : null;
  if (typeof value !== 'string' || value.length > 40) return null;
  const parts = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})$/.exec(
    value.slice(0, 19),
  );
  if (!parts) return null;
  let suffix = value.slice(19);
  if (suffix.startsWith('.')) {
    const fraction = /^\.\d{1,9}/.exec(suffix);
    if (!fraction) return null;
    suffix = suffix.slice(fraction[0].length);
  }
  const offset = /^[+-](\d{2}):(\d{2})$/.exec(suffix);
  if (suffix !== '' && suffix !== 'Z' && !offset) return null;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > (days.at(month - 1) ?? 0) ||
    Number(parts[4]) > 23 ||
    Number(parts[5]) > 59 ||
    Number(parts[6]) > 59 ||
    Number(offset?.[1] ?? 0) > 23 ||
    Number(offset?.[2] ?? 0) > 59
  )
    return null;
  const utc = suffix ? value : `${value}Z`;
  const timestamp = Date.parse(utc.replace(' ', 'T'));
  return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}

/** Reads only a checked row's server-owned direct clock. Unsupported SQL
 * expressions, absent values and unowned clocks remain unknown; no evaluation
 * or caller timestamp fallback occurs. Date metadata retains milliseconds while
 * the checked raw payload preserves its original precision. */
export function checkedEvidenceTime(
  row: Record<string, unknown> | undefined,
  snapshot: ICaseEvidence['sourceSnapshot'],
): Date | null {
  const column = directClock(snapshot);
  return row && column && Object.hasOwn(row, column)
    ? checkedTimestamp(Reflect.get(row, column))
    : null;
}
