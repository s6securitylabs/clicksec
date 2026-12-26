import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { inspectArchiveBucketSafety } from '@/lake/archiveBucketSafety';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { headArchiveObject } from '@/lake/archiveStorage';
import { requireArchiveNativeFetch } from '@/lake/testSupport/archiveNativeFetch';

const live =
  process.env.CLICKSEC_ARCHIVE_LIVE === 'true' ? describe : describe.skip;
live('owned disposable RustFS retention capabilities', () => {
  it('observes no lifecycle policy and removes only the exact old owned version', async () => {
    jest.useRealTimers();
    jest.retryTimes(0);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = requireArchiveNativeFetch();
    const fixture = await createArchiveLiveFixture();
    try {
      const configuration = fixture.configuration;
      const safety = await inspectArchiveBucketSafety(configuration);
      expect(safety.automaticExpiry).toBe('none');
      const enable = await signedArchiveS3Request(configuration, {
        method: 'PUT',
        query: { versioning: '' },
        headers: { 'content-type': 'application/xml' },
        body: '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>',
      });
      expect(enable.status).toBe(200);
      expect((await inspectArchiveBucketSafety(configuration)).versioning).toBe(
        'enabled',
      );
      const key =
        'tenants/owned-capability/exports/version-proof/part-000.parquet';
      const original = await signedArchiveS3Request(configuration, {
        method: 'PUT',
        key,
        body: 'original evidence',
      });
      expect(original.ok).toBe(true);
      const first = await headArchiveObject(configuration, key);
      expect(first?.versionId).toBeTruthy();
      expect(first?.etag).toBeTruthy();
      const newer = await signedArchiveS3Request(configuration, {
        method: 'PUT',
        key,
        body: 'newer evidence',
      });
      expect(newer.ok).toBe(true);
      const second = await headArchiveObject(configuration, key);
      expect(second?.versionId).toBeTruthy();
      expect(second?.versionId).not.toBe(first?.versionId);
      const oldRead = await signedArchiveS3Request(configuration, {
        method: 'GET',
        key,
        query: { versionId: first!.versionId! },
      });
      expect(await oldRead.text()).toBe('original evidence');
      const remove = await signedArchiveS3Request(configuration, {
        method: 'DELETE',
        key,
        query: { versionId: first!.versionId! },
      });
      expect(remove.ok).toBe(true);
      const gone = await signedArchiveS3Request(configuration, {
        method: 'GET',
        key,
        query: { versionId: first!.versionId! },
      });
      expect(gone.status).toBe(404);
      expect((await headArchiveObject(configuration, key))?.versionId).toBe(
        second?.versionId,
      );
    } finally {
      try {
        await fixture.close();
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  }, 120000);
});
