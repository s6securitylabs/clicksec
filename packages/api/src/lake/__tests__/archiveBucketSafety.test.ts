import { inspectArchiveBucketSafety } from '@/lake/archiveBucketSafety';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { archiveObjectParams, headArchiveObject } from '@/lake/archiveStorage';

const configuration = {
  enabled: false,
  storageEndpoint: 'https://storage.example.test',
  storageBucket: 'archive',
  storageAccessKey: 'test-access',
  storageSecretKey: 'test-secret',
  staleAfterMs: 30000,
  observationPrecisionMs: 1000,
};
const response = (
  status: number,
  body: string,
  headers: Record<string, string> = {},
) => new Response(body, { status, headers });

describe('archive retention capabilities', () => {
  beforeEach(() => {
    jest.mocked(fetch).mockReset();
  });
  it('observes no lifecycle expiry and enabled versioning only from actual successful responses', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        response(
          404,
          '<Error><Code>NoSuchLifecycleConfiguration</Code></Error>',
        ),
      )
      .mockResolvedValueOnce(
        response(
          200,
          '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
        ),
      );
    await expect(inspectArchiveBucketSafety(configuration)).resolves.toEqual({
      automaticExpiry: 'none',
      versioning: 'enabled',
    });
    expect(
      jest
        .mocked(fetch)
        .mock.calls.every(([, request]) => request?.method === 'GET'),
    ).toBe(true);
  });
  it('refuses an unsupported lifecycle endpoint and a suspended versioning claim', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        response(501, '<Error><Code>NotImplemented</Code></Error>'),
      )
      .mockResolvedValueOnce(
        response(
          200,
          '<VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>',
        ),
      );
    await expect(inspectArchiveBucketSafety(configuration)).resolves.toEqual({
      automaticExpiry: 'unavailable',
      versioning: 'suspended',
    });
  });
  it('reports configured lifecycle rules without claiming a hold protects originals', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        response(
          200,
          '<LifecycleConfiguration><Rule><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>',
        ),
      )
      .mockResolvedValueOnce(response(200, '<VersioningConfiguration/>'));
    await expect(inspectArchiveBucketSafety(configuration)).resolves.toEqual({
      automaticExpiry: 'configured',
      versioning: 'disabled',
    });
  });
  it('requires one complete lifecycle Error document with exactly one authoritative Code', async () => {
    for (const body of [
      '<Other><Code>NoSuchLifecycleConfiguration</Code></Other>',
      '<Error><Code>NoSuchLifecycleConfiguration</Code><Code>AccessDenied</Code></Error>',
      '<Error><Code>NoSuchLifecycleConfiguration</Code><Code>NoSuchLifecycleConfiguration</Code></Error>',
      '<Error><Code>NoSuchLifecycleConfiguration</Code></Error><Other/>',
      '<Error><Code>NoSuchLifecycleConfiguration</Code><Message>broken</Error>',
      '<Error><Code>NoSuchLifecycleConfiguration</Code><Unexpected>AccessDenied</Unexpected></Error>',
      '<Error><Code>NoSuchLifecycleConfiguration</Code><Message><Code>AccessDenied</Code></Message></Error>',
    ]) {
      jest.mocked(fetch).mockResolvedValueOnce(response(404, body));
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(response(200, '<VersioningConfiguration/>'));
      expect(
        (await inspectArchiveBucketSafety(configuration)).automaticExpiry,
      ).toBe('unavailable');
    }
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        response(
          404,
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchLifecycleConfiguration</Code><Message>The lifecycle configuration does not exist.</Message><BucketName>archive</BucketName><Resource>/archive</Resource><RequestId>request</RequestId><HostId>host</HostId></Error>',
        ),
      );
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response(200, '<VersioningConfiguration/>'));
    expect(
      (await inspectArchiveBucketSafety(configuration)).automaticExpiry,
    ).toBe('none');
  });
  it('retains exact opaque version and ETag observations without claiming an unversioned object is immutable', async () => {
    jest.mocked(fetch).mockResolvedValueOnce(
      response(200, '', {
        'content-length': '100',
        'x-amz-server-side-encryption': 'AES256',
        etag: '"opaque"',
        'x-amz-version-id': 'version-1',
      }),
    );
    await expect(
      headArchiveObject(configuration, 'owned/part.parquet'),
    ).resolves.toMatchObject({
      bytes: 100,
      versionId: 'version-1',
      etag: '"opaque"',
    });
    jest.mocked(fetch).mockResolvedValueOnce(
      response(200, '', {
        'content-length': '100',
        'x-amz-server-side-encryption': 'AES256',
      }),
    );
    expect(
      (await headArchiveObject(configuration, 'owned/part.parquet'))?.versionId,
    ).toBeUndefined();
  });
  it('pins signed HEAD and ClickHouse object URLs to the exact version', async () => {
    jest.mocked(fetch).mockResolvedValueOnce(
      response(200, '', {
        'content-length': '1',
        'x-amz-version-id': 'opaque+/v=1',
        etag: '"e"',
      }),
    );
    await headArchiveObject(configuration, 'owned/part.parquet', 'opaque+/v=1');
    expect(String(jest.mocked(fetch).mock.calls.at(-1)?.[0])).toContain(
      'versionId=opaque%2B%2Fv%3D1',
    );
    expect(
      archiveObjectParams(configuration, 'owned/part.parquet', 'opaque+/v=1')
        .objectUrl,
    ).toContain('versionId=opaque%2B%2Fv%3D1');
  });
  it('accepts only bounded complete versioning documents and exact status structure', async () => {
    for (const [body, expected] of [
      [
        '<?xml version="1.0"?><VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>',
        'disabled',
      ],
      ['<Other><Status>Enabled</Status></Other>', 'unavailable'],
      [
        '<VersioningConfiguration><Status>Enabled</Status><Status>Suspended</Status></VersioningConfiguration>',
        'unavailable',
      ],
      [
        '<VersioningConfiguration>unexpected</VersioningConfiguration>',
        'unavailable',
      ],
      ['<VersioningConfiguration/><Other/>', 'unavailable'],
    ]) {
      jest.mocked(fetch).mockResolvedValueOnce(response(501, ''));
      jest.mocked(fetch).mockResolvedValueOnce(response(200, body));
      expect((await inspectArchiveBucketSafety(configuration)).versioning).toBe(
        expected,
      );
    }
  });
});

it('signs body-bearing control requests with validated numeric header normalization', async () => {
  jest.mocked(fetch).mockResolvedValueOnce(response(200, ''));
  await expect(
    signedArchiveS3Request(configuration, {
      method: 'PUT',
      query: { versioning: '' },
      body: 'abc',
    }),
  ).resolves.toMatchObject({ status: 200 });
  expect(jest.mocked(fetch).mock.calls.at(-1)?.[1]?.headers).toMatchObject({
    'Content-Length': '3',
  });
});
