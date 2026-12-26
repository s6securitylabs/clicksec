import { inspectArchiveBucketSafety } from '@/lake/archiveBucketSafety';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { headArchiveObject } from '@/lake/archiveStorage';
import {
  observeGenuineArchiveReplacement,
  verifyGenuineArchiveOriginalAbsence,
} from '@/testSupport/genuineArchiveStorage';

jest.mock('@/lake/archiveBucketSafety', () => ({
  inspectArchiveBucketSafety: jest.fn(),
}));
jest.mock('@/lake/archiveS3Request', () => ({
  signedArchiveS3Request: jest.fn(),
}));
jest.mock('@/lake/archiveStorage', () => ({ headArchiveObject: jest.fn() }));
const configuration = {
  enabled: true,
  storageEndpoint: 'http://127.0.0.1:38010',
  storageBucket: 'owned-bucket',
  staleAfterMs: 30000,
  observationPrecisionMs: 1000,
};
const original = {
  key: 'owned/original',
  versionId: 'old-version',
  etag: 'old-etag',
  bytes: 3,
  checksum: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
};
const current = {
  key: original.key,
  versionId: 'current-version',
  etag: 'current-etag',
  bytes: 3,
  checksum: 'cb8379ac2098aa165029e3938a51da0bcecfc008fd6795f401178647f96c5b34',
};
const head = jest.mocked(headArchiveObject);
const request = jest.mocked(signedArchiveS3Request);
const protection = jest.mocked(inspectArchiveBucketSafety);
beforeEach(() => {
  jest.resetAllMocks();
  protection.mockResolvedValue({
    versioning: 'enabled',
    automaticExpiry: 'none',
  });
});

it('captures exact original bytes and a distinct current replacement before destructive admission', async () => {
  head
    .mockResolvedValueOnce({ ...original, encryption: 'AES256' })
    .mockResolvedValueOnce({ ...current, encryption: 'AES256' });
  request
    .mockResolvedValueOnce(new Response('abc'))
    .mockResolvedValueOnce(new Response('def'));
  await expect(
    observeGenuineArchiveReplacement(configuration, original),
  ).resolves.toEqual(current);
  expect(request.mock.calls.map(call => call[1])).toEqual([
    {
      method: 'GET',
      key: original.key,
      query: { versionId: original.versionId },
    },
    {
      method: 'GET',
      key: original.key,
      query: { versionId: current.versionId },
    },
  ]);
});

it('requires a specific signed missing-version document, protected bucket and byte-identical current version', async () => {
  head
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...current, encryption: 'AES256' });
  request
    .mockResolvedValueOnce(
      new Response('<Error><Code>NoSuchVersion</Code></Error>', {
        status: 404,
      }),
    )
    .mockResolvedValueOnce(new Response('def'));
  await expect(
    verifyGenuineArchiveOriginalAbsence(configuration, original, current),
  ).resolves.toBe(true);
  expect(protection).toHaveBeenCalledTimes(2);
  expect(request.mock.calls.every(call => call[1].method === 'GET')).toBe(true);
});

it.each(['missing', '<Error><Code>AccessDenied</Code></Error>'])(
  'refuses a generic or inaccessible 404 without declaring expiry',
  async document => {
    head.mockResolvedValue(null);
    request.mockResolvedValue(new Response(document, { status: 404 }));
    await expect(
      verifyGenuineArchiveOriginalAbsence(configuration, original, current),
    ).rejects.toThrow('Original archive absence is unconfirmed');
  },
);

it('refuses an original that still exists without issuing a deletion', async () => {
  head.mockResolvedValue({ ...original, encryption: 'AES256' });
  await expect(
    verifyGenuineArchiveOriginalAbsence(configuration, original, current),
  ).rejects.toThrow('Original archive absence is unconfirmed');
  expect(request).not.toHaveBeenCalled();
});

it('refuses a replacement whose body changed despite matching metadata', async () => {
  head
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...current, encryption: 'AES256' });
  request
    .mockResolvedValueOnce(
      new Response('<Error><Code>NoSuchVersion</Code></Error>', {
        status: 404,
      }),
    )
    .mockResolvedValueOnce(new Response('ghi'));
  await expect(
    verifyGenuineArchiveOriginalAbsence(configuration, original, current),
  ).rejects.toThrow('Current archive replacement changed');
});

it('refuses suspended protection even when object observations look successful', async () => {
  protection.mockResolvedValue({
    versioning: 'suspended',
    automaticExpiry: 'none',
  });
  await expect(
    verifyGenuineArchiveOriginalAbsence(configuration, original, current),
  ).rejects.toThrow('Original archive bucket protection is unconfirmed');
  expect(head).not.toHaveBeenCalled();
});

it('refuses to verify a replacement for a different key', async () => {
  head
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...current, encryption: 'AES256' });
  request
    .mockResolvedValueOnce(
      new Response('<Error><Code>NoSuchVersion</Code></Error>', {
        status: 404,
      }),
    )
    .mockResolvedValueOnce(new Response('def'));
  await expect(
    verifyGenuineArchiveOriginalAbsence(configuration, original, {
      ...current,
      key: 'different/key',
    }),
  ).rejects.toThrow('Current archive replacement changed');
});
