import {
  ensureIngestCursorTable,
  indicatorClient,
  readIngestCursor,
  writeIngestCursor,
} from '@/threatIntel/storage';

jest.mock('@/config', () => {
  const config = jest.requireActual('@/config');
  return {
    ...config,
    THREAT_INTEL: {
      ...config.THREAT_INTEL,
      edlToken: 'synthetic-int-cursor-token',
    },
  };
});

// Real ClickHouse from the managed integration harness. Proves the newest
// saved page wins after separate inserts and survives a fresh client.
let client: ReturnType<typeof indicatorClient>;
const scope = `cursor-int-${process.pid}-${Date.now()}`;
beforeAll(async () => {
  client = indicatorClient();
  await ensureIngestCursorTable(client);
  // Creating it again against the existing table is harmless.
  await ensureIngestCursorTable(client);
});
afterAll(async () => {
  await client?.close();
});

it('reads page 1 for a scope that has never been saved', async () => {
  expect(await readIngestCursor(client, `${scope}-unsaved`)).toBe(1);
});

it('reads back the newest saved page, from a fresh client too', async () => {
  await writeIngestCursor(client, scope, 502);
  await new Promise(resolve => setTimeout(resolve, 5));
  await writeIngestCursor(client, scope, 1003);
  await writeIngestCursor(client, `${scope}-other`, 9);
  expect(await readIngestCursor(client, scope)).toBe(1003);
  const fresh = indicatorClient();
  try {
    expect(await readIngestCursor(fresh, scope)).toBe(1003);
    expect(await readIngestCursor(fresh, `${scope}-other`)).toBe(9);
  } finally {
    await fresh.close();
  }
});
