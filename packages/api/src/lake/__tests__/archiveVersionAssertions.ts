import type { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { signedArchiveS3Request } from '@/lake/archiveS3Request';
import { headArchiveObject } from '@/lake/archiveStorage';
import type { LakeExportManifestAuthority } from '@/models/lakeExportManifest';

/** Replacement remains current while product readers keep the original exact version. */
export async function replacePublishedArchiveKey(
  fixture: Awaited<ReturnType<typeof createArchiveLiveFixture>>,
  manifest: LakeExportManifestAuthority,
) {
  expect(manifest.version).toBe('clicksec-parquet-manifest-v2');
  const object = manifest.objects.at(0);
  if (object?.versionId == null || object.etag == null)
    throw new Error('Published version authority is absent');
  const overwrite = await signedArchiveS3Request(fixture.configuration, {
    method: 'PUT',
    key: object.key,
    body: 'different current replacement: original must remain pinned',
  });
  expect(overwrite.ok).toBe(true);
  const current = await headArchiveObject(fixture.configuration, object.key);
  expect(current?.versionId).not.toBe(object.versionId);
  expect(current?.etag).not.toBe(object.etag);
  const original = await headArchiveObject(
    fixture.configuration,
    object.key,
    object.versionId,
  );
  expect(original).toMatchObject({
    versionId: object.versionId,
    etag: object.etag,
    bytes: object.bytes,
  });
  if (current?.versionId == null)
    throw new Error('Replacement version receipt is missing');
  return { key: object.key, versionId: current.versionId, etag: current.etag };
}
