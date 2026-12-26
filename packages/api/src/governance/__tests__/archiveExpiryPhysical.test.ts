import { ArchiveExpiryAuthoritySchema } from '@/governance/archiveExpiryAuthority';
import { submitExactArchiveVersionExpiry } from '@/governance/archiveExpiryPhysical';
import { inspectArchiveBucketSafety } from '@/lake/archiveBucketSafety';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { headArchiveObject } from '@/lake/archiveStorage';

jest.mock('@/lake/archiveS3Request');
jest.mock('@/lake/archiveBucketSafety');
jest.mock('@/lake/archiveStorage', () => ({
  ...jest.requireActual('@/lake/archiveStorage'),
  headArchiveObject: jest.fn(),
}));
const head = jest.mocked(headArchiveObject);
const request = jest.mocked(signedArchiveS3Request);
const safety = jest.mocked(inspectArchiveBucketSafety);
const configuration = {
  enabled: true,
  storageEndpoint: 'https://archive.internal',
  storageBucket: 'originals',
  storageAccessKey: 'fixture-access',
  storageSecretKey: 'fixture-secret',
  staleAfterMs: 60000,
  observationPrecisionMs: 1000,
};
const authority = () =>
  ArchiveExpiryAuthoritySchema.parse({
    endpoint: configuration.storageEndpoint,
    bucket: configuration.storageBucket,
    manifestHash: 'a'.repeat(64),
    retentionDays: 30,
    observedAt: '2026-10-06T10:00:00Z',
    cutoff: '2026-09-06T10:00:00Z',
    objects: [
      {
        key: 'tenants/a/exports/b/part.parquet',
        versionId: 'original',
        etag: '"original"',
        bytes: 4,
        checksum: 'b'.repeat(64),
      },
    ],
  });
const original = {
  versionId: 'original',
  etag: '"original"',
  bytes: 4,
  encryption: 'AES256' as const,
};
const missing = (code = 'NoSuchVersion') =>
  new Response(
    `<Error><Code>${code}</Code><Message>Fixture error</Message></Error>`,
    { status: 404 },
  );
beforeEach(() => {
  jest.resetAllMocks();
  safety.mockResolvedValue({ automaticExpiry: 'none', versioning: 'enabled' });
  head.mockResolvedValueOnce(original).mockResolvedValue(null);
  request
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockImplementation(async () => missing());
});

it('deletes only the recorded original version and requires a checked absence receipt', async () => {
  await expect(
    submitExactArchiveVersionExpiry(configuration, authority(), 0),
  ).resolves.toBe(true);
  expect(request.mock.calls[0]).toEqual([
    configuration,
    {
      method: 'DELETE',
      key: authority().objects[0]!.key,
      query: { versionId: 'original' },
    },
  ]);
  expect(request.mock.calls[1]).toEqual([
    configuration,
    {
      method: 'GET',
      key: authority().objects[0]!.key,
      query: { versionId: 'original' },
      headers: { Range: 'bytes=0-0' },
    },
  ]);
  expect(safety).toHaveBeenCalled();
});

it('reconciles a lost delete acknowledgement or an already absent submitted version without deleting the current key', async () => {
  request.mockReset();
  request
    .mockRejectedValueOnce(new Error('Acknowledgement lost'))
    .mockImplementation(async () => missing());
  await expect(
    submitExactArchiveVersionExpiry(configuration, authority(), 0),
  ).resolves.toBe(true);
  head.mockReset();
  head.mockResolvedValue(null);
  request.mockReset();
  request.mockImplementation(async () => missing());
  await expect(
    submitExactArchiveVersionExpiry(configuration, authority(), 0),
  ).resolves.toBe(true);
  expect(request.mock.calls.every(call => call[1].method === 'GET')).toBe(true);
});

it('does not call storage with unpinned, out of range or relocated authority', async () => {
  for (const changed of [
    { ...configuration, storageEndpoint: 'https://replacement.internal' },
    { ...configuration, storageBucket: 'replacement' },
  ])
    await expect(
      submitExactArchiveVersionExpiry(changed, authority(), 0),
    ).rejects.toThrow();
  for (const index of [-1, 1, 0.5])
    await expect(
      submitExactArchiveVersionExpiry(configuration, authority(), index),
    ).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(head).not.toHaveBeenCalled();
});

it('refuses changed observations, failed writes, ambiguous errors and unavailable bucket protection', async () => {
  head.mockReset();
  head.mockResolvedValue({ ...original, etag: 'replacement' });
  await expect(
    submitExactArchiveVersionExpiry(configuration, authority(), 0),
  ).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  for (const response of [
    missing('NoSuchBucket'),
    missing('AccessDenied'),
    new Response(
      '<Error><Code>NoSuchVersion</Code><Code>NoSuchKey</Code></Error>',
      { status: 404 },
    ),
    new Response('<Error><Code>NoSuchVersion</Code></Error>', { status: 403 }),
    new Response('not an error document', { status: 404 }),
  ]) {
    head.mockReset();
    head.mockResolvedValue(null);
    request.mockReset();
    request.mockResolvedValueOnce(response);
    await expect(
      submitExactArchiveVersionExpiry(configuration, authority(), 0),
    ).rejects.toThrow();
  }
  request.mockReset();
  request.mockImplementation(async () => missing());
  safety.mockResolvedValue({
    automaticExpiry: 'unavailable',
    versioning: 'unavailable',
  });
  await expect(
    submitExactArchiveVersionExpiry(configuration, authority(), 0),
  ).rejects.toThrow();
});
