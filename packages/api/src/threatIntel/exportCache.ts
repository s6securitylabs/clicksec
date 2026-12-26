/** A finished export, ready to send or to answer a conditional request. */
export type CachedExport = {
  body: string;
  etag: string;
  lastModified?: string;
  contentType: string;
};

// Firewalls poll these lists every few minutes, often several at once, and
// each build runs a FINAL ... GROUP BY over the whole indicator table. The
// list changes at most once per ingestion run (hourly by default), so serving
// one build for a minute removes nearly all of that cost.
export const EXPORT_CACHE_TTL_MS = 60_000;
// Bounds memory. A key is one combination of list kind and query filters, so
// real deployments use a handful; anything beyond this is rebuilt each time.
const MAX_ENTRIES = 32;
// A body larger than this is not kept. The default 100,000 indicators make
// well under this as text.
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

type Entry = {
  value: CachedExport;
  expiresAt: number;
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
};
const entries = new Map<string, Entry>();
let retainedBytes = 0;
const building = new Map<string, Promise<CachedExport>>();
// Bumped whenever the cache is cleared, so a build that started before the
// clear never stores its now-stale result.
let generation = 0;

function removeEntry(key: string) {
  const entry = entries.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  retainedBytes -= entry.bytes;
  entries.delete(key);
}

/** Drop every cached export. Storage calls this after writing indicators. */
export function clearExportCache() {
  generation++;
  for (const key of entries.keys()) removeEntry(key);
  building.clear();
}

/**
 * Return a fresh cached export for `key`, or build one. Concurrent requests
 * for the same key share a single build. A failed build is not cached, so the
 * next request tries again.
 *
 * Callers must authenticate before calling this: the cache is keyed only on
 * the export's content, not on who asked for it.
 */
export async function cachedExport(
  key: string,
  build: () => Promise<CachedExport>,
  now: () => number = Date.now,
): Promise<CachedExport> {
  const hit = entries.get(key);
  if (hit && hit.expiresAt > now()) return hit.value;
  if (hit) removeEntry(key);
  const pending = building.get(key);
  if (pending) return pending;
  const started = generation;
  const promise = build()
    .then(value => {
      const bytes = Buffer.byteLength(value.body);
      if (started === generation && bytes <= MAX_BODY_BYTES) {
        while (
          entries.size >= MAX_ENTRIES ||
          retainedBytes + bytes > MAX_TOTAL_BYTES
        )
          removeEntry(entries.keys().next().value!);
        // Release expired bodies even when no caller asks for that key again.
        const timer = setTimeout(() => removeEntry(key), EXPORT_CACHE_TTL_MS);
        timer.unref();
        entries.set(key, {
          value,
          expiresAt: now() + EXPORT_CACHE_TTL_MS,
          bytes,
          timer,
        });
        retainedBytes += bytes;
      }
      return value;
    })
    .finally(() => {
      if (building.get(key) === promise) building.delete(key);
    });
  building.set(key, promise);
  return promise;
}
