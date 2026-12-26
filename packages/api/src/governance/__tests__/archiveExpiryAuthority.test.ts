import { prepareOriginalArchiveExpiry } from '@/governance/archiveExpiryAuthority';
import { headArchiveObject } from '@/lake/archiveStorage';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';

jest.mock('@/lake/archiveStorage', () => ({
  ...jest.requireActual('@/lake/archiveStorage'),
  headArchiveObject: jest.fn(),
}));
const head = jest.mocked(headArchiveObject);
const teamId = '64b000000000000000000001';
const configuration = {
  enabled: true,
  storageEndpoint: 'https://archive.internal',
  storageBucket: 'originals',
  storageAccessKey: 'fixture-access',
  storageSecretKey: 'fixture-secret',
  staleAfterMs: 60000,
  observationPrecisionMs: 1000,
};
const object = (suffix: string) => ({
  key: `${deriveParquetOwnerPrefix({ teamId })}/exports/abc/${suffix}.parquet`,
  checksum: 'c'.repeat(64),
  bytes: 4,
  versionId: `original-${suffix}`,
  etag: `"etag-${suffix}"`,
});
const manifest = () => ({
  version: 'clicksec-parquet-manifest-v2',
  teamId,
  pipelineId: '64b000000000000000000002',
  manifestId: '60000000-0000-4000-8000-000000000001',
  manifestHash: 'a'.repeat(64),
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'd'.repeat(64),
  rowCount: 1,
  totalBytes: 8,
  writeClosed: true,
  signal: 'logs',
  table: 'otel_logs',
  objects: [object('a'), object('b')],
});
const observation = (suffix: string) => ({
  bytes: 4,
  etag: `"etag-${suffix}"`,
  versionId: `original-${suffix}`,
  encryption: 'AES256' as const,
  lastModified: 'Tue, 01 Sep 2026 10:00:00 GMT',
  storageDate: 'Tue, 06 Oct 2026 10:00:00 GMT',
});
beforeEach(() => {
  head.mockReset();
  head.mockImplementation(async (_configuration, key) =>
    observation(key.endsWith('a.parquet') ? 'a' : 'b'),
  );
});

it('captures every original version using the storage clock and leaves current versions unselected', async () => {
  const prepared = await prepareOriginalArchiveExpiry(
    teamId,
    manifest(),
    30,
    configuration,
  );
  expect(prepared).toMatchObject({
    endpoint: 'https://archive.internal',
    bucket: 'originals',
    manifestHash: 'a'.repeat(64),
    retentionDays: 30,
    observedAt: '2026-10-06T10:00:00.000Z',
    cutoff: '2026-09-06T10:00:00.000Z',
    objects: manifest().objects,
  });
  expect(head.mock.calls.map(call => call.slice(1))).toEqual(
    manifest().objects.map(pin => [pin.key, pin.versionId]),
  );
  expect(JSON.stringify(prepared)).not.toContain('fixture-secret');
  expect(JSON.stringify(prepared)).not.toContain('fixture-access');
});

it('refuses foreign ownership, legacy/unpinned authority and shared catalog mode before storage access', async () => {
  for (const raw of [
    { ...manifest(), teamId: '64b000000000000000000003' },
    { ...manifest(), version: 'clicksec-parquet-manifest-v1' },
    {
      ...manifest(),
      objects: [{ ...object('a'), versionId: undefined }, object('b')],
    },
    {
      ...manifest(),
      objects: [{ ...object('a'), key: 'foreign/a' }, object('b')],
    },
  ])
    await expect(
      prepareOriginalArchiveExpiry(teamId, raw, 30, configuration),
    ).rejects.toThrow();
  await expect(
    prepareOriginalArchiveExpiry(teamId, manifest(), 30, {
      ...configuration,
      catalogUrl: 'https://catalog.internal',
    }),
  ).rejects.toThrow();
  expect(head).not.toHaveBeenCalled();
});

it('refuses any young, missing, changed or unprotected original', async () => {
  for (const changed of [
    null,
    { ...observation('b'), lastModified: 'Tue, 06 Oct 2026 09:00:00 GMT' },
    { ...observation('b'), versionId: 'replacement' },
    { ...observation('b'), etag: 'replacement' },
    { ...observation('b'), bytes: 5 },
    { ...observation('b'), encryption: 'unknown' as const },
  ]) {
    head.mockResolvedValueOnce(observation('a')).mockResolvedValueOnce(changed);
    await expect(
      prepareOriginalArchiveExpiry(teamId, manifest(), 30, configuration),
    ).rejects.toThrow();
  }
});

it('identifies storage-observed age refusal separately from unavailable storage authority', async () => {
  head.mockResolvedValue({
    ...observation('a'),
    lastModified: 'Sun, 06 Sep 2026 10:00:00 GMT',
  });
  await expect(
    prepareOriginalArchiveExpiry(
      teamId,
      {
        ...manifest(),
        objects: [object('a')],
        totalBytes: 4,
      },
      30,
      configuration,
    ),
  ).rejects.toMatchObject({ name: 'ArchiveExpiryNotDueError' });
});

it('does not infer age from application dates or malformed or inconsistent storage clocks', async () => {
  for (const changed of [
    { lastModified: undefined },
    { storageDate: undefined },
    { lastModified: '2020-01-01' },
    { storageDate: '9999-01-01' },
    { storageDate: 'Tue, 01 Sep 2026 09:00:00 GMT' },
    { storageDate: 'Wed, 07 Oct 2026 10:00:00 GMT' },
  ]) {
    head
      .mockResolvedValueOnce(observation('a'))
      .mockResolvedValueOnce({ ...observation('b'), ...changed });
    await expect(
      prepareOriginalArchiveExpiry(teamId, manifest(), 30, configuration),
    ).rejects.toThrow();
  }
  for (const days of [0, 0.5, 36501])
    await expect(
      prepareOriginalArchiveExpiry(teamId, manifest(), days, configuration),
    ).rejects.toThrow();
});

it('supports the full reviewed archive-retention policy range without changing its storage age authority', async () => {
  head.mockImplementation(async (_configuration, key) => ({
    ...observation(key.endsWith('a.parquet') ? 'a' : 'b'),
    lastModified: new Date(Date.UTC(1900, 0, 1, 10)).toUTCString(),
  }));
  const authority = await prepareOriginalArchiveExpiry(
    teamId,
    manifest(),
    36500,
    configuration,
  );
  expect(authority.retentionDays).toBe(36500);
  expect(authority.observedAt).toBe('2026-10-06T10:00:00.000Z');
  expect(Date.parse(authority.observedAt) - Date.parse(authority.cutoff)).toBe(
    36500 * 86400000,
  );
  expect(authority.objects).toEqual(manifest().objects);
});
