import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
import { ListingTracker } from '@/threatIntel/listings';
import { ingestCursorScope } from '@/threatIntel/storage';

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
  rows,
  stored,
  decision,
  passes,
  exported,
  client,
} = threatFeedHarness();

it('keeps an entry while it is listed, however old its MISP timestamp is', async () => {
  misp.attributes = list(LIST, A, 400);
  for (let i = 0; i < 3; i++) await run();
  const found = await stored();
  expect(Object.keys(found)).toEqual(A);
  expect(Object.values(found).every(isLong)).toBe(true);
  expect(await decision()).toEqual({
    decision: 'applied',
    listed: 5,
    known: 5,
    delisted: 0,
  });
});

it('expires a delisted entry after two complete passes without it, and restores it if listed again', async () => {
  misp.attributes = list(LIST, A);
  await run();
  await run();
  misp.attributes = list(LIST, KEPT);
  await run();
  expect(isLong((await stored())[GONE])).toBe(true);
  await run();
  let found = await stored();
  expect(isShort(found[GONE])).toBe(true);
  expect(KEPT.every(value => isLong(found[value]))).toBe(true);
  expect(await decision()).toMatchObject({ decision: 'applied', delisted: 1 });
  // Later passes do not push the expiry back.
  const { left } = found[GONE];
  await run();
  found = await stored();
  expect(found[GONE].left).toBeLessThan(left - HOUR / 2);
  expect(await decision()).toMatchObject({ delisted: 0 });
  // No replaced version is left on disk to come back after cleanup.
  const [raw] = await rows<{ n: string }>(
    `SELECT count() AS n FROM default.threat_indicators
    WHERE source = {source:String} AND value = '${GONE}'`,
  );
  expect(Number(raw.n)).toBe(1);
  misp.attributes = list(LIST, A);
  await run();
  expect(isLong((await stored())[GONE])).toBe(true);
});

describe('passes that must not clear anything', () => {
  // One complete pass without GONE is already on record, so a single further
  // complete pass would expire it.
  beforeEach(async () => {
    misp.attributes = list(LIST, A);
    await run();
    await run();
    misp.attributes = list(LIST, KEPT);
    await run();
  });
  const unchanged = async () => {
    const found = await stored();
    expect(Object.keys(found)).toEqual(A);
    expect(Object.values(found).every(isLong)).toBe(true);
  };

  it('is one complete pass away from expiry', async () => {
    await unchanged();
    await run();
    expect(isShort((await stored())[GONE])).toBe(true);
  });

  it('failed part way', async () => {
    misp.failPage = 2;
    const before = await passes();
    await expect(run()).rejects.toThrow('HTTP 403');
    expect(await passes()).toBe(before);
    await unchanged();
    // The next run resumes at the failed page, which starts mid-way.
    misp.failPage = undefined;
    await run();
    expect(await passes()).toBe(before);
    await unchanged();
  });

  it('stopped by the indicator cap', async () => {
    const before = await passes();
    THREAT_INTEL.maxIndicators = 2;
    await run();
    expect(await passes()).toBe(before);
    await unchanged();
  });

  it('interrupted without a word', async () => {
    const before = await passes();
    // A run that stopped after page 1 and never said how it ended.
    time.clock += HOUR;
    const dead = await ListingTracker.open(
      client(),
      {
        scope: ingestCursorScope(THREAT_INTEL),
        source: THREAT_INTEL.source,
        retentionDays: 30,
        snapshotEvents: [LIST],
      },
      1,
    );
    await dead.start();
    // It could still be running, so the next pass does not count.
    await task().execute();
    expect(await passes()).toBe(before);
    await unchanged();
    // Once it has been silent for long enough, passes count again.
    time.clock += HOUR;
    await run();
    expect(isShort((await stored())[GONE])).toBe(true);
  });

  it('overlapped by another run', async () => {
    const before = await passes();
    let nested: Promise<void> | undefined;
    misp.onPage = async page => {
      if (page !== 2 || nested) return;
      nested = task().execute();
      await nested;
    };
    await run();
    expect(nested).toBeDefined();
    expect(await passes()).toBe(before);
    await unchanged();
  });

  it('an empty answer', async () => {
    misp.attributes = [];
    for (let i = 0; i < 3; i++) await run();
    expect(await decision()).toMatchObject({ decision: 'held', listed: 0 });
    await unchanged();
  });

  it('a snapshot event missing from an otherwise good answer', async () => {
    misp.attributes = list(REPORT, ['9.9.1.1', '9.9.1.2']);
    for (let i = 0; i < 3; i++) await run();
    expect(await decision()).toMatchObject({ decision: 'held', listed: 0 });
    const found = await stored();
    expect(A.every(value => isLong(found[value]))).toBe(true);
  });

  it('a suddenly tiny answer', async () => {
    misp.attributes = list(LIST, A.slice(0, 1));
    for (let i = 0; i < 3; i++) await run();
    expect(await decision()).toMatchObject({ decision: 'held', listed: 1 });
    await unchanged();
  });
});

it('counts a pass that spans several runs, and only once it reaches the end', async () => {
  misp.attributes = list(LIST, A);
  await run();
  await run();
  const before = await passes();
  // Two runs per pass: pages 1-2, then page 3 and the end.
  THREAT_INTEL.maxIndicators = 4;
  misp.attributes = list(LIST, KEPT.concat('8.8.1.6'));
  await run();
  expect(await passes()).toBe(before);
  expect(isLong((await stored())[GONE])).toBe(true);
  for (let i = 0; i < 4; i++) await run();
  expect(await passes()).toBeGreaterThan(before + 1);
  const found = await stored();
  expect(isShort(found[GONE])).toBe(true);
  expect(KEPT.concat('8.8.1.6').every(value => isLong(found[value]))).toBe(
    true,
  );
});

it('keeps a value that another snapshot feed still lists', async () => {
  const shared = '8.8.9.9';
  misp.attributes = [
    ...list(LIST, [...KEPT, shared]),
    ...list(LIST_B, [shared]),
  ];
  await run();
  await run();
  misp.attributes = [...list(LIST, KEPT), ...list(LIST_B, [shared])];
  for (let i = 0; i < 3; i++) await run();
  expect(isLong((await stored())[shared])).toBe(true);
  expect((await stored())[shared].event).toBe(LIST_B);
  // Gone from both: now it expires. LIST_B still lists something else.
  misp.attributes = [...list(LIST, KEPT), ...list(LIST_B, ['8.8.9.8'])];
  for (let i = 0; i < 3; i++) await run();
  expect(isShort((await stored())[shared])).toBe(true);
});

it('gives a value back to an event feed with the age-based expiry of that feed', async () => {
  const shared = '8.8.9.9';
  const report = list(REPORT, [shared], 10);
  misp.attributes = [...list(LIST, [...KEPT, shared]), ...report];
  await run();
  await run();
  misp.attributes = [...list(LIST, KEPT), ...report];
  for (let i = 0; i < 3; i++) await run();
  const row = (await stored())[shared];
  expect(row.event).toBe(REPORT);
  expect(row.expires).toBe(report[0].timestamp * 1000 + 30 * DAY);
});

it('leaves event feeds and unclassified feeds on age-based expiry', async () => {
  const report = [
    ...list(REPORT, ['9.9.2.1', '9.9.2.2'], 10),
    ...list(REPORT, ['9.9.2.3'], 29),
  ];
  misp.attributes = [...report, ...list(LIST, KEPT)];
  await run();
  const first = await stored();
  for (const { value, timestamp } of report) {
    expect(first[value].seen).toBe(
      new Date(timestamp * 1000).toISOString().replace('T', ' ').slice(0, -1),
    );
    expect(first[value].expires).toBe(timestamp * 1000 + 30 * DAY);
  }
  // Leaving the results changes nothing for them.
  misp.attributes = list(LIST, KEPT);
  for (let i = 0; i < 3; i++) await run();
  const later = await stored();
  for (const { value, timestamp } of report)
    expect(later[value].expires).toBe(timestamp * 1000 + 30 * DAY);
});

it('upgrades a table with existing rows in place, and the previous release can still read and write it', async () => {
  const seed = readFileSync(
    resolve(
      __dirname,
      '../../../../../docker/otel-collector/schema/seed/00016_threat_indicators.sql',
    ),
    'utf8',
  ).replace(/^--.*$/gm, '');
  await client().command({ query: seed });
  const definition = () =>
    rows<{ q: string }>(
      `SELECT create_table_query AS q FROM system.tables
      WHERE database = 'default' AND name = 'threat_indicators'`,
    );
  const before = await definition();
  const iso = (time: number) => new Date(time).toISOString();
  const old = (value: string, seenDaysAgo: number, importedAt: number) => ({
    value,
    type: 'ipv4',
    source: THREAT_INTEL.source,
    tags: [],
    confidence: 50,
    first_seen: iso(time.clock - seenDaysAgo * DAY),
    last_seen: iso(time.clock - seenDaysAgo * DAY),
    expires_at: iso(time.clock + (30 - seenDaysAgo) * DAY),
    ingested_at: iso(importedAt),
    misp_event_id: LIST,
    misp_attribute_uuid: '',
    to_ids: true,
  });
  const stale = Array.from({ length: 12 }, (_, i) => `8.8.7.${i + 1}`);
  await client().insert({
    table: 'default.threat_indicators',
    format: 'JSONEachRow',
    values: [
      ...KEPT.map(value => old(value, 2, time.clock - 10 * 60000)),
      ...stale.map(value => old(value, 5, time.clock - 3 * DAY)),
      // Dated in the future: must still be replaced.
      { ...old('8.8.7.99', -20, time.clock - 3 * DAY) },
    ],
  });
  misp.attributes = list(LIST, KEPT, 400);
  await run();
  // The first pass only sets the baseline.
  expect(await decision()).toMatchObject({ decision: 'baseline', known: 4 });
  const baseline = await stored();
  expect(stale.every(value => baseline[value].left > DAY)).toBe(true);
  await run();
  expect(await decision()).toMatchObject({ decision: 'applied', delisted: 13 });
  const found = await stored();
  expect(KEPT.every(value => isLong(found[value]))).toBe(true);
  expect([...stale, '8.8.7.99'].every(value => isShort(found[value]))).toBe(
    true,
  );
  expect(await definition()).toEqual(before);
  // With no snapshot feeds the importer writes what the previous release wrote.
  THREAT_INTEL.snapshotEvents = [];
  await run();
  expect(await stored()).toMatchObject(
    Object.fromEntries(
      Object.entries(found).map(([value, { seen }]) => [value, { seen }]),
    ),
  );
});

it('holds the first pass when it returns far less than the last import stored', async () => {
  const iso = (time: number) => new Date(time).toISOString();
  await client().insert({
    table: 'default.threat_indicators',
    format: 'JSONEachRow',
    values: A.map(value => ({
      value,
      type: 'ipv4',
      source: THREAT_INTEL.source,
      tags: [],
      confidence: 50,
      first_seen: iso(time.clock - DAY),
      last_seen: iso(time.clock - DAY),
      expires_at: iso(time.clock + 29 * DAY),
      ingested_at: iso(time.clock - 60000),
      misp_event_id: LIST,
      misp_attribute_uuid: '',
      to_ids: true,
    })),
  });
  misp.attributes = list(LIST, A.slice(0, 1));
  for (let i = 0; i < 3; i++) await run();
  expect(await decision()).toMatchObject({ decision: 'held', known: 5 });
  expect(Object.values(await stored()).every(r => r.left > 20 * DAY)).toBe(
    true,
  );
});

it('drops delisted entries from every export, through the cache', async () => {
  const listed = [
    '8.8.4.1',
    '8.8.5.0/24',
    '2606:4700::1',
    'listed.example',
    'https://listed.example/a',
  ];
  const gone = [
    '8.8.4.2',
    '8.8.6.0/24',
    '2606:4700::2',
    'gone.example',
    'https://gone.example/a',
  ];
  // Old timestamps: before this change none of these would be exported.
  misp.attributes = list(LIST, [...listed, ...gone], 400);
  await run();
  await run();
  expect(await exported()).toEqual({
    ip: '8.8.4.1\n8.8.4.2\n8.8.5.0/24\n8.8.6.0/24\n',
    ipv6: '2606:4700::1\n2606:4700::2\n',
    domain: 'gone.example\nlisted.example\n',
    url: 'gone.example/a\nlisted.example/a\n',
    csv: [...listed, ...gone].sort().map(value => `"${value}"`),
  });
  // The cache is warm now. Delisting has to clear it.
  misp.attributes = list(LIST, listed, 400);
  await run();
  await run();
  expect(await exported()).toEqual({
    ip: '8.8.4.1\n8.8.5.0/24\n',
    ipv6: '2606:4700::1\n',
    domain: 'listed.example\n',
    url: 'listed.example/a\n',
    csv: listed.sort().map(value => `"${value}"`),
  });
});

it('shows why an event with old attributes has no stored rows', async () => {
  // Accepted by the mapping and inserted, but already past expiry plus the
  // seven days after which ClickHouse cleans up.
  misp.attributes = [
    ...list(REPORT, ['9.9.3.1', '9.9.3.2'], 400),
    ...list(REPORT, ['9.9.3.3'], 1),
  ];
  await run();
  await client().command({
    query: 'OPTIMIZE TABLE default.threat_indicators FINAL',
  });
  expect(Object.keys(await stored())).toEqual(['9.9.3.3']);
});
