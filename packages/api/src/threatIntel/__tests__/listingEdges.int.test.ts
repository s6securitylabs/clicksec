import { THREAT_INTEL } from '@/config';
import {
  A,
  DAY,
  GONE,
  HOUR,
  isLong,
  isShort,
  KEPT,
  LIST,
  LIST_B,
  REPORT,
  threatFeedHarness,
} from '@/testSupport/threatFeedHarness';

jest.mock('@/config', () => {
  const config = jest.requireActual('@/config');
  return {
    ...config,
    THREAT_INTEL: {
      ...config.THREAT_INTEL,
      apiKey: 'synthetic-misp-key',
      edlToken: 'synthetic-listing-token',
      pageSize: 2,
      maxIndicators: 1000,
      requestTimeoutMs: 5000,
    },
  };
});
jest.mock('@/middleware/auth', () => ({
  validateUserAccessKey: (_req, res) => res.sendStatus(401),
}));

const {
  misp,
  time,
  list,
  task,
  run,
  stored,
  decision,
  passes,
  exported,
  client,
} = threatFeedHarness();

const text = (values: string[]) => [...values].sort().join('\n') + '\n';
const ips = async () => (await exported()).ip;

/** Rows as an import without listings stored them, `daysAgo` days ago. */
const storeOld = (event: string, values: string[], daysAgo: number) => {
  const iso = (at: number) => new Date(at).toISOString();
  return client().insert({
    table: 'default.threat_indicators',
    format: 'JSONEachRow',
    values: values.map(value => ({
      value,
      type: 'ipv4',
      source: THREAT_INTEL.source,
      tags: [],
      confidence: 50,
      first_seen: iso(time.clock - 5 * DAY),
      last_seen: iso(time.clock - 5 * DAY),
      expires_at: iso(time.clock + 25 * DAY),
      ingested_at: iso(time.clock - daysAgo * DAY),
      misp_event_id: event,
      misp_attribute_uuid: '',
      to_ids: true,
    })),
  });
};

describe('what the firewall list shows', () => {
  it('keeps a delisted address through the grace period, drops it after, and takes it back', async () => {
    // Close to real time, so the grace period is still running for ClickHouse.
    time.clock += 4 * DAY - 6 * HOUR;
    misp.attributes = list(LIST, A, 400);
    await run();
    await run();
    misp.attributes = list(LIST, KEPT, 400);
    await run();
    await run();
    expect(isShort((await stored())[GONE])).toBe(true);
    expect(await ips()).toBe(text(A));
  });

  it('takes back an address that returns after it had gone', async () => {
    misp.attributes = list(LIST, A, 400);
    await run();
    await run();
    misp.attributes = list(LIST, KEPT, 400);
    await run();
    await run();
    expect(await ips()).toBe(text(KEPT));
    misp.attributes = list(LIST, A, 400);
    await run();
    expect(await ips()).toBe(text(A));
    // It has to be missing twice again before it goes.
    misp.attributes = list(LIST, KEPT, 400);
    await run();
    expect(await ips()).toBe(text(A));
    await run();
    expect(await ips()).toBe(text(KEPT));
  });

  it('keeps an address until the last of several feeds drops it', async () => {
    misp.attributes = [...list(LIST, A), ...list(LIST_B, [GONE, '8.8.2.1'])];
    await run();
    await run();
    misp.attributes = [...list(LIST, KEPT), ...list(LIST_B, [GONE, '8.8.2.1'])];
    for (let i = 0; i < 3; i++) await run();
    expect(await ips()).toBe(text([...A, '8.8.2.1']));
    misp.attributes = [...list(LIST, KEPT), ...list(LIST_B, ['8.8.2.1'])];
    for (let i = 0; i < 3; i++) await run();
    expect(await ips()).toBe(text([...KEPT, '8.8.2.1']));
  });

  it('drops an address that MISP starts to hold back as known good', async () => {
    misp.attributes = list(LIST, A);
    await run();
    await run();
    misp.warninglist.add(GONE);
    await run();
    await run();
    expect(await ips()).toBe(text(KEPT));
  });
});

it('reads on past a page that the warninglist emptied', async () => {
  misp.attributes = list(LIST, A);
  misp.warninglist = new Set(A.slice(0, 2));
  await run();
  await run();
  expect(await decision()).toMatchObject({ decision: 'applied', listed: 3 });
  expect(await ips()).toBe(text(A.slice(2)));
});

it('is not misled by a database that would order later pages another way', async () => {
  misp.attributes = list(LIST, A);
  for (let i = 0; i < 4; i++) await run();
  expect(await decision()).toMatchObject({ listed: 5, delisted: 0 });
  expect(await ips()).toBe(text(A));
});

it('forgives an entry that slipped between pages while MISP removed another', async () => {
  misp.attributes = list(LIST, A);
  await run();
  await run();
  // The first entry goes once page 1 is read, so the third moves to page 1.
  misp.onPage = async page => {
    if (page === 2 && misp.attributes.length === A.length)
      misp.attributes = misp.attributes.slice(1);
  };
  await run();
  expect(await decision()).toMatchObject({ listed: 4 });
  for (let i = 0; i < 3; i++) await run();
  const found = await stored();
  expect(A.slice(1).every(value => isLong(found[value]))).toBe(true);
  expect(isShort(found[A[0]])).toBe(true);
});

it('delists nothing while two imports run together, and settles once they stop', async () => {
  misp.attributes = list(LIST, A);
  await run();
  await run();
  const before = await passes();
  misp.attributes = list(LIST, KEPT);
  // Both have started before either gets an answer.
  let waiting = 0;
  let open = () => {};
  const both = new Promise<void>(done => (open = done));
  misp.onPage = async () => {
    if (++waiting >= 2) open();
    await both;
  };
  time.clock += HOUR;
  await Promise.all([task().execute(), task().execute()]);
  expect(waiting).toBeGreaterThan(2);
  misp.onPage = undefined;
  // At most the one that finished last can count, and only the first absence.
  expect(await passes()).toBe(before);
  expect(isLong((await stored())[GONE])).toBe(true);
  await run();
  expect(isLong((await stored())[GONE])).toBe(true);
  await run();
  expect(await ips()).toBe(text(KEPT));
});

it('keeps the entries of an event outside the import window until retention ends, and renews them when it is back', async () => {
  misp.attributes = [
    ...list(LIST, A, 400),
    ...list(LIST_B, ['8.8.2.1', '8.8.2.2'], 400),
  ];
  misp.published.set(LIST, time.clock);
  await run();
  await run();
  const { expires } = (await stored())[GONE];
  // Unchanged for over 30 days: MISP leaves the whole event out.
  misp.published.set(LIST, time.clock - 31 * DAY);
  for (let i = 0; i < 3; i++) await run();
  expect(await decision()).toMatchObject({ decision: 'held', listed: 0 });
  expect(await decision(LIST_B)).toMatchObject({ decision: 'applied' });
  expect((await stored())[GONE].expires).toBe(expires);
  expect(await ips()).toBe(text([...A, '8.8.2.1', '8.8.2.2']));
  // Nothing renews them, so a feed that has died does not block for ever.
  time.clock += 30 * DAY;
  await run();
  expect((await stored())[GONE].left).toBeLessThan(0);
  misp.published.set(LIST, time.clock);
  await run();
  expect(Object.values(await stored()).every(isLong)).toBe(true);
});

describe('a feed named after tracking began', () => {
  const stale = Array.from({ length: 12 }, (_, i) => `8.8.7.${i + 1}`);

  it('clears its stale rows instead of holding them', async () => {
    THREAT_INTEL.snapshotEvents = [LIST];
    misp.attributes = list(LIST, KEPT);
    await run();
    await run();
    await storeOld(LIST_B, stale, 3);
    await storeOld(LIST_B, ['8.8.2.1', '8.8.2.2'], 0);
    THREAT_INTEL.snapshotEvents = [LIST, LIST_B];
    misp.attributes = [
      ...list(LIST, KEPT),
      ...list(LIST_B, ['8.8.2.1', '8.8.2.2']),
    ];
    await run();
    expect(await decision(LIST_B)).toMatchObject({
      decision: 'baseline',
      known: 2,
    });
    const { left } = (await stored())[stale[0]];
    expect(left).toBeGreaterThan(20 * DAY);
    await run();
    expect(await decision(LIST_B)).toMatchObject({
      decision: 'applied',
      delisted: 12,
    });
    expect(await ips()).toBe(text([...KEPT, '8.8.2.1', '8.8.2.2']));
  });

  it('still holds an answer far smaller than what was stored, however often it repeats', async () => {
    THREAT_INTEL.snapshotEvents = [LIST];
    misp.attributes = list(LIST, KEPT);
    await run();
    await storeOld(LIST_B, stale, 0);
    THREAT_INTEL.snapshotEvents = [LIST, LIST_B];
    misp.attributes = [...list(LIST, KEPT), ...list(LIST_B, stale.slice(0, 2))];
    for (let i = 0; i < 4; i++) await run();
    expect(await decision(LIST_B)).toMatchObject({
      decision: 'held',
      known: 12,
    });
    expect(await ips()).toBe(text([...KEPT, ...stale]));
  });
});

it('picks up again after a long time without the setting', async () => {
  time.clock -= 20 * DAY;
  misp.attributes = list(LIST, A);
  await run();
  await run();
  time.clock += 20 * DAY;
  // Meanwhile the importer ran without listings, and the list moved on.
  const later = A.map(value => value.replace('8.8.1.', '8.8.3.'));
  await storeOld(LIST, [...later, '8.8.3.9'], 0);
  misp.attributes = list(LIST, later.slice(0, 1));
  await run();
  expect(await decision()).toMatchObject({ decision: 'held' });
  misp.attributes = list(LIST, later);
  await run();
  expect(await ips()).toContain('8.8.3.9\n');
  await run();
  expect(await decision()).toMatchObject({ decision: 'applied' });
  expect(await ips()).toBe(text(later));
});

it('ages out a list that really shrank to under half, and never sooner', async () => {
  misp.attributes = list(LIST, A);
  await run();
  await run();
  misp.attributes = list(LIST, A.slice(0, 2));
  for (let i = 0; i < 3; i++) await run();
  expect(await decision()).toMatchObject({ decision: 'held', listed: 2 });
  const held = await stored();
  expect(A.every(value => isLong(held[value]))).toBe(true);
  time.clock += 30 * DAY;
  await run();
  await run();
  expect(await decision()).toMatchObject({ decision: 'applied', known: 2 });
  const found = await stored();
  expect(A.slice(2).every(value => found[value].left <= DAY)).toBe(true);
  expect(A.slice(0, 2).every(value => isLong(found[value]))).toBe(true);
});

it('does not let an event feed that repeats an old report bring an address back', async () => {
  const report = list(REPORT, [GONE], 29);
  misp.attributes = [...list(LIST, A), ...report];
  await run();
  await run();
  // The report runs out in a day, about when the grace period ends.
  misp.attributes = [...list(LIST, KEPT), ...report];
  for (let i = 0; i < 4; i++) await run();
  expect(await ips()).toBe(text(KEPT));
});
