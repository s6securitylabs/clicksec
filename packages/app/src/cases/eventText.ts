import type { StateTone } from '@/components/StateBadge';

type EventRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is EventRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function getText(record: unknown, key: string): string | undefined {
  if (!isRecord(record) || !Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const MAPS = ['LogAttributes', 'SpanAttributes', 'ResourceAttributes'];

/** What people look for first when they compare events. */
export const ENTITY_FIELDS = [
  'ServiceName',
  'TraceId',
  'service.name',
  'user.name',
  'host.name',
  'source.ip',
];

export type EntityValue = { field: string; mapKey?: string; value: string };

export function getEntityValues(event: EventRecord): EntityValue[] {
  return ENTITY_FIELDS.flatMap(key =>
    [
      { field: key, value: getText(event, key) },
      ...MAPS.map(map => ({
        field: map,
        mapKey: key,
        value: getText(event[map], key),
      })),
    ].flatMap(({ value, ...rest }) =>
      value === undefined ? [] : [{ ...rest, value }],
    ),
  );
}

function getMessage(event: EventRecord): string {
  const metric = getText(event, 'MetricName');
  if (metric) {
    const value = getText(event, 'Value');
    return value ? `${metric}: ${value}` : metric;
  }
  return (
    getText(event, 'Body') ??
    getText(event, 'SpanName') ??
    // An unknown shape is shown as it is, so that nothing gets lost.
    JSON.stringify(event)
  );
}

function getLevel(event: EventRecord) {
  const text = getText(event, 'SeverityText');
  if (text) return text;
  const status = getText(event, 'StatusCode');
  return status && /error$/i.test(status) ? 'Error' : undefined;
}

function getLevelTone(level: string): StateTone {
  if (/^(err|fatal|crit|alert|emerg)/i.test(level)) return 'danger';
  if (/^warn/i.test(level)) return 'warning';
  return 'neutral';
}

/** The few words that tell a person what an event is about. */
export function describeEvent(event: EventRecord) {
  const level = getLevel(event);
  const service = getText(event, 'ServiceName');
  const host = getText(event.ResourceAttributes, 'host.name');
  return {
    message: getMessage(event),
    level: level && {
      label: level.charAt(0).toUpperCase() + level.slice(1).toLowerCase(),
      tone: getLevelTone(level),
    },
    origin:
      service && host ? `${service} on ${host}` : (service ?? host ?? null),
  };
}
