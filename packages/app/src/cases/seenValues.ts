import type { TimelineEntry } from '@/cases/api';
import { type EntityValue, getEntityValues } from '@/cases/eventText';
import { caseSearchUrl } from '@/cases/searchLinks';
import type { useSources } from '@/source';

const MARGIN_MS = 5 * 60_000;

const FIELDS: { label: string; keys: string[] }[] = [
  { label: 'source.ip', keys: ['source.ip'] },
  { label: 'user.name', keys: ['user.name'] },
  { label: 'host.name', keys: ['host.name'] },
  { label: 'Service', keys: ['ServiceName', 'service.name'] },
];

type Seen = { value: string; entity: EntityValue; entries: TimelineEntry[] };

/** The addresses, people, hosts and services named in the loaded events. */
export function getSeenValues(entries: TimelineEntry[]) {
  return FIELDS.flatMap(({ label, keys }) => {
    const byValue = new Map<string, Seen>();
    for (const entry of entries) {
      if (!entry.available || !entry.event) continue;
      for (const entity of getEntityValues(entry.event)) {
        if (!keys.includes(entity.mapKey ?? entity.field)) continue;
        const { value } = entity;
        const seen = byValue.get(value) ?? { value, entity, entries: [] };
        if (!seen.entries.includes(entry)) seen.entries.push(entry);
        byValue.set(value, seen);
      }
    }
    const values = Array.from(byValue.values()).sort(
      (a, b) =>
        b.entries.length - a.entries.length || a.value.localeCompare(b.value),
    );
    return values.length > 0 ? [{ label, values }] : [];
  });
}

type Sources = ReturnType<typeof useSources>['data'];

/**
 * A search for the value in the source where it was first seen, from just
 * before its first event to just after its last one. There is none when that
 * source is gone, reads other storage by now, or when no event has a time.
 */
export function getSeenSearch({ entity, entries }: Seen, sources: Sources) {
  const [{ sourceId, provenance }] = entries;
  const source = sources?.find(({ id }) => id === sourceId);
  const snapshot = provenance?.sourceSnapshot;
  if (
    !source ||
    !snapshot ||
    source.connection !== snapshot.connectionId ||
    source.from.databaseName !== snapshot.databaseName ||
    source.from.tableName !== snapshot.tableName
  ) {
    return undefined;
  }
  const times = entries
    .filter(entry => entry.sourceId === sourceId)
    .map(entry => Date.parse(entry.observedAt ?? ''))
    .filter(time => !Number.isNaN(time));
  if (times.length === 0) return undefined;
  const href = caseSearchUrl({
    sourceId,
    field: entity.field,
    mapKey: entity.mapKey,
    value: entity.value,
    context: {
      from: Math.min(...times) - MARGIN_MS,
      to: Math.max(...times) + MARGIN_MS,
      where: '',
      whereLanguage: 'sql',
    },
  });
  return href == null ? undefined : { href, sourceName: source.name };
}
