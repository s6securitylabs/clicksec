import { z } from 'zod';

export const unsignedCount = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,19})$/)
  .refine(value => BigInt(value) <= (1n << 64n) - 1n);
export const unitPrice = z
  .string()
  .max(14)
  .refine(value => {
    const parts = value.split('.');
    return (
      parts.length <= 2 &&
      /^(?:0|[1-9][0-9]{0,6})$/.test(parts[0] ?? '') &&
      (parts[1] == null || /^[0-9]{1,6}$/.test(parts[1])) &&
      Number(value) <= 1_000_000
    );
  });

function priceMillionths(value: string) {
  const [whole, fraction = ''] = unitPrice.parse(value).split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
}
function amount(value: bigint) {
  return `${value / 1_000_000n}.${(value % 1_000_000n).toString().padStart(6, '0')}`;
}

/** A snapshot estimate, rounded down by less than one millionth of currency.
 * No price, replication multiplier or future growth is invented.
 */
export function estimateStorageCost(bytes: string, price?: string) {
  unsignedCount.parse(bytes);
  if (price == null) return null;
  return {
    amount: amount((BigInt(bytes) * priceMillionths(price)) / (1n << 30n)),
    period: '30-day snapshot' as const,
  };
}
export function estimateDeliveryCost(units: string, price?: string) {
  unsignedCount.parse(units);
  return price == null
    ? null
    : { amount: amount((BigInt(units) * priceMillionths(price)) / 1_000_000n) };
}

export type CounterVolume =
  | { status: 'available'; units: string; provenance: 'advisory' }
  | { status: 'unavailable'; reason: 'missing-or-invalid-counter' };
const sample = z.object({
  instanceId: z.string().min(1).max(128),
  timestamp: z.string().datetime(),
  value: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

/** Complete per-instance samples are required; resets cannot reconstruct the
 * unobserved increments before a reset. Exporter counters include retries.
 */
export function counterVolume(
  raw: unknown,
  start: string,
  end: string,
): CounterVolume {
  const unavailable = {
    status: 'unavailable',
    reason: 'missing-or-invalid-counter',
  } as const;
  const parsed = z.array(sample).min(2).max(3872).safeParse(raw);
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (
    !parsed.success ||
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs % 15_000 !== 0 ||
    endMs % 15_000 !== 0 ||
    endMs <= startMs ||
    endMs - startMs > 30 * 60_000
  )
    return unavailable;
  const instances = new Map<string, Map<number, number>>();
  for (const row of parsed.data) {
    const timestamp = Date.parse(row.timestamp);
    const points = instances.get(row.instanceId) ?? new Map<number, number>();
    if (
      timestamp < startMs ||
      timestamp > endMs ||
      timestamp % 15_000 !== 0 ||
      points.has(timestamp)
    )
      return unavailable;
    points.set(timestamp, row.value);
    instances.set(row.instanceId, points);
  }
  if (instances.size > 32) return unavailable;
  let units = 0n;
  for (const points of instances.values()) {
    let previous = points.get(startMs);
    if (previous == null) return unavailable;
    for (
      let timestamp = startMs + 15_000;
      timestamp <= endMs;
      timestamp += 15_000
    ) {
      const current = points.get(timestamp);
      if (current == null || current < previous) return unavailable;
      units += BigInt(current) - BigInt(previous);
      previous = current;
    }
  }
  if (!unsignedCount.safeParse(units.toString()).success) return unavailable;
  return {
    status: 'available',
    units: units.toString(),
    provenance: 'advisory',
  };
}
