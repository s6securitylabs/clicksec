import {
  type CachedExport,
  cachedExport,
  clearExportCache,
  EXPORT_CACHE_TTL_MS,
} from '@/threatIntel/exportCache';

const result = (body: string): CachedExport => ({
  body,
  etag: `"${body}"`,
  contentType: 'text/plain; charset=utf-8',
});

beforeEach(() => clearExportCache());
afterEach(() => {
  clearExportCache();
  jest.useRealTimers();
});

it('expires an entry after the time limit and rebuilds it', async () => {
  let clock = 1_000;
  const now = () => clock;
  const build = jest.fn(async () => result(`v${build.mock.calls.length}`));
  expect((await cachedExport('k', build, now)).body).toBe('v1');
  clock += EXPORT_CACHE_TTL_MS - 1;
  expect((await cachedExport('k', build, now)).body).toBe('v1');
  clock += 1;
  expect((await cachedExport('k', build, now)).body).toBe('v2');
  expect(build).toHaveBeenCalledTimes(2);
});

it('keeps the time limit to about a minute', () => {
  expect(EXPORT_CACHE_TTL_MS).toBe(60_000);
});

it('does not store a build that started before the cache was cleared', async () => {
  let finish!: (value: CachedExport) => void;
  const slow = cachedExport(
    'k',
    () =>
      new Promise<CachedExport>(resolve => {
        finish = resolve;
      }),
  );
  clearExportCache();
  finish(result('stale'));
  expect((await slow).body).toBe('stale');
  const fresh = jest.fn(async () => result('fresh'));
  expect((await cachedExport('k', fresh)).body).toBe('fresh');
  expect(fresh).toHaveBeenCalledTimes(1);
});

it('bounds the number of cached lists', async () => {
  for (let i = 0; i < 40; i++)
    await cachedExport(`k${i}`, async () => result(`v${i}`));
  const rebuilt = jest.fn(async () => result('again'));
  // The oldest keys were evicted; a recent one is still cached.
  expect((await cachedExport('k0', rebuilt)).body).toBe('again');
  expect((await cachedExport('k39', rebuilt)).body).toBe('v39');
  expect(rebuilt).toHaveBeenCalledTimes(1);
});

it('does not keep a very large body', async () => {
  const big = 'x'.repeat(16 * 1024 * 1024 + 1);
  await cachedExport('big', async () => result(big));
  const again = jest.fn(async () => result('small'));
  expect((await cachedExport('big', again)).body).toBe('small');
});

it('evicts older lists when their combined bodies exceed the memory budget', async () => {
  const body = 'x'.repeat(12 * 1024 * 1024);
  for (const key of ['a', 'b', 'c'])
    await cachedExport(key, async () => result(body));
  const rebuilt = jest.fn(async () => result('rebuilt'));
  expect((await cachedExport('b', rebuilt)).body).toBe(body);
  expect((await cachedExport('a', rebuilt)).body).toBe('rebuilt');
  expect(rebuilt).toHaveBeenCalledTimes(1);
});

it('releases expired bodies without another request', async () => {
  jest.useFakeTimers();
  await cachedExport('idle', async () => result('idle body'));
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(EXPORT_CACHE_TTL_MS);
  expect(jest.getTimerCount()).toBe(0);
  const build = jest.fn(async () => result('fresh'));
  expect((await cachedExport('idle', build)).body).toBe('fresh');
  expect(build).toHaveBeenCalledTimes(1);
});

it('shares a failure with concurrent callers but does not cache it', async () => {
  const failing = jest.fn(async () => {
    throw new Error('synthetic');
  });
  await expect(
    Promise.all([cachedExport('k', failing), cachedExport('k', failing)]),
  ).rejects.toThrow('synthetic');
  expect(failing).toHaveBeenCalledTimes(1);
  const ok = jest.fn(async () => result('ok'));
  expect((await cachedExport('k', ok)).body).toBe('ok');
});
