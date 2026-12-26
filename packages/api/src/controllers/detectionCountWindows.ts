import {
  MAX_PREVIEW_WINDOWS,
  PreviewBoundsError,
  type PreviewWindow,
} from '@/controllers/detectionPreview';

export class CountObservationUnavailableError extends Error {}

/** Empty successful count buckets prove zero matches. No telemetry or query
 * failure can enter this function; those failures retain their typed refusal. */
export function countPreviewWindows(
  rows: Record<string, unknown>[],
  input: {
    from: Date;
    to: Date;
    intervalMs: number;
    grouped: boolean;
    correlation: boolean;
  },
): PreviewWindow[] {
  const from = input.from.getTime();
  const to = input.to.getTime();
  if (from % input.intervalMs || to % input.intervalMs)
    throw new PreviewBoundsError(
      'Preview requires complete UTC-aligned evaluation windows',
    );
  if ((to - from) / input.intervalMs > MAX_PREVIEW_WINDOWS)
    throw new PreviewBoundsError(
      `Preview accepts at most ${MAX_PREVIEW_WINDOWS} windows`,
    );
  const buckets = new Map<number, Map<string, number>>();
  for (const row of rows) {
    const bucket = row.__hdx_time_bucket ?? row.__hdx_time_bucket2 ?? row.ts;
    const raw = row.__hdx_value ?? row.value;
    const value = raw == null || raw === '' ? NaN : Number(raw);
    const at = Date.parse(String(bucket));
    if (
      !Number.isFinite(value) ||
      !Number.isFinite(at) ||
      at < from ||
      at >= to ||
      (at - from) % input.intervalMs
    )
      throw new CountObservationUnavailableError(
        'Preview returned an unusable count observation',
      );
    const group = input.correlation
      ? `entity:${String(row.entity ?? '')}`
      : input.grouped
        ? Object.entries(row)
            .filter(
              ([key]) =>
                ![
                  '__hdx_time_bucket',
                  '__hdx_time_bucket2',
                  '__hdx_value',
                ].includes(key),
            )
            .map(([key, value]) => `${key}:${String(value)}`)
            .join(', ')
        : '';
    const existing = buckets.get(at) ?? new Map<string, number>();
    if (existing.has(group))
      throw new CountObservationUnavailableError(
        'Preview returned duplicate aggregate groups',
      );
    existing.set(group, value);
    buckets.set(at, existing);
  }
  const known = new Set<string>(input.grouped ? [] : ['']);
  const windows: PreviewWindow[] = [];
  for (let at = from; at < to; at += input.intervalMs) {
    const bucket = buckets.get(at);
    for (const group of bucket?.keys() ?? []) known.add(group);
    if (!known.size && !bucket?.size) known.add('');
    for (const group of known) {
      if (windows.length >= MAX_PREVIEW_WINDOWS)
        throw new PreviewBoundsError(
          `Preview accepts at most ${MAX_PREVIEW_WINDOWS} group windows`,
        );
      windows.push({
        startTime: new Date(at).toISOString(),
        group,
        value: bucket?.get(group) ?? 0,
      });
    }
  }
  return windows;
}
