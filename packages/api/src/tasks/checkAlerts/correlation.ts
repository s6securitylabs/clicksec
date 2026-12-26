import {
  CorrelationShapeSchema,
  MAX_CORRELATION_ENTITIES,
  MAX_CORRELATION_EVENTS,
} from '@hyperdx/common-utils/dist/detectionCorrelation';
import { z } from 'zod';

export { MAX_CORRELATION_ENTITIES, MAX_CORRELATION_EVENTS };
export const CorrelationRuleSchema = CorrelationShapeSchema;
export type CorrelationRule = z.infer<typeof CorrelationRuleSchema>;
export type CorrelationEvent = Readonly<{
  eventId: string;
  contentHash: string;
  entity: string;
  timestampNanos: string;
  first: boolean;
  second: boolean;
}>;
export class CorrelationRefusalError extends Error {}

const time = (value: string) => {
  try {
    return BigInt(value);
  } catch {
    throw new CorrelationRefusalError(
      'Correlation requires native event timestamps',
    );
  }
};

/** Each second-stage event contributes once in the closed window containing
 * the later event of its earliest distinct matching pair. Ordered pairs retain
 * their second-event anchor; unordered pairs may complete with a later first.
 * Two intervals of first-stage history prevent recounting an earlier match.
 * Receipt order never supplies sequence order and one event cannot pair with
 * itself. Overflow/unknown identity is a refusal, never a truncated success. */
export function evaluateCorrelation(
  input: CorrelationRule,
  events: readonly CorrelationEvent[],
  bounds: { fromNanos: string; toNanos: string },
) {
  const parsed = CorrelationRuleSchema.safeParse(input);
  if (!parsed.success)
    throw new CorrelationRefusalError(
      'Supported shapes require a 1–60 minute interval',
    );
  const from = time(bounds.fromNanos);
  const to = time(bounds.toNanos);
  if (to <= from)
    throw new CorrelationRefusalError('Correlation window is invalid');
  const interval = BigInt(parsed.data.withinMinutes) * 60_000_000_000n;
  const unique = new Map<string, CorrelationEvent>();
  for (const event of events) {
    if (!event.eventId || !event.contentHash)
      throw new CorrelationRefusalError(
        'Correlation requires stable event identities',
      );
    if (!event.entity || event.entity.length > 512)
      throw new CorrelationRefusalError(
        'Correlation requires an entity for every matched event',
      );
    const prior = unique.get(event.eventId);
    if (
      prior &&
      (prior.contentHash !== event.contentHash ||
        prior.entity !== event.entity ||
        prior.timestampNanos !== event.timestampNanos)
    )
      throw new CorrelationRefusalError(
        'Conflicting correlation identity content',
      );
    unique.set(
      event.eventId,
      prior
        ? {
            ...prior,
            first: prior.first || event.first,
            second: prior.second || event.second,
          }
        : event,
    );
  }
  if (unique.size > MAX_CORRELATION_EVENTS)
    throw new CorrelationRefusalError(
      `Correlation accepts at most ${MAX_CORRELATION_EVENTS} events`,
    );
  const unordered = parsed.data.shape === 'same-entity-window.v1';
  const firstLookback = unordered ? 2n * interval : interval;
  const entities = new Map<string, CorrelationEvent[]>();
  for (const event of unique.values()) {
    const timestamp = time(event.timestampNanos);
    if (timestamp < from - firstLookback || timestamp >= to) continue;
    const group = entities.get(event.entity) ?? [];
    group.push(event);
    entities.set(event.entity, group);
  }
  if (entities.size > MAX_CORRELATION_ENTITIES)
    throw new CorrelationRefusalError(
      `Correlation accepts at most ${MAX_CORRELATION_ENTITIES} entities`,
    );
  const result: { entity: string; value: number }[] = [];
  for (const [entity, group] of entities) {
    const first = group
      .filter(event => event.first)
      .map(event => ({ id: event.eventId, at: time(event.timestampNanos) }))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    let value = 0;
    for (const second of group) {
      const timestamp = time(second.timestampNanos);
      if (!second.second || timestamp < (unordered ? from - interval : from))
        continue;
      const earliest = timestamp - interval;
      const latest = unordered ? timestamp + interval : timestamp - 1n;
      // Binary search keeps a full cohort bounded without constructing pairs.
      let low = 0;
      let high = first.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (first.at(mid)!.at < earliest) low = mid + 1;
        else high = mid;
      }
      const candidate = first.at(low);
      const match =
        candidate?.id === second.eventId ? first.at(low + 1) : candidate;
      if (!match || match.at > latest) continue;
      const anchor = match.at > timestamp ? match.at : timestamp;
      if (anchor >= from && anchor < to) value += 1;
    }
    if (value) result.push({ entity, value });
  }
  return result.sort((a, b) => a.entity.localeCompare(b.entity));
}
