import { collectPublishedOriginals } from '@/governance/archiveUsage';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';

const teamId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const original = {
  key: `${deriveParquetOwnerPrefix({ teamId })}/exports/owned/part.parquet`,
  checksum: 'd'.repeat(64),
  bytes: 10,
  versionId: 'original-version',
  etag: 'original-etag',
};
const manifest = () => ({
  version: 'clicksec-parquet-manifest-v2',
  manifestId: '00000000-0000-4000-8000-000000000001',
  manifestHash: 'a'.repeat(64),
  teamId,
  pipelineId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
  identityVersion: 'clicksec.event-id.v1',
  identityHash: 'b'.repeat(64),
  schemaHash: 'c'.repeat(64),
  rowCount: 1,
  totalBytes: 10,
  writeClosed: true,
  objects: [original],
});

it('counts an original object version once across multiple published references', () => {
  const measured = collectPublishedOriginals(teamId, [manifest(), manifest()]);
  expect(measured.bytes).toBe('10');
  expect(measured.objects).toHaveLength(1);
  expect(measured.manifests).toBe(2);
});

it('distinguishes separate original versions at the same key', () => {
  const measured = collectPublishedOriginals(teamId, [
    manifest(),
    { ...manifest(), objects: [{ ...original, versionId: 'second-version' }] },
  ]);
  expect(measured.bytes).toBe('20');
  expect(measured.objects).toHaveLength(2);
});

it('reports an explicitly observed empty published inventory as zero', () => {
  expect(collectPublishedOriginals(teamId, [])).toEqual({
    bytes: '0',
    objects: [],
    manifests: 0,
  });
});

it('refuses inconsistent references rather than undercounting shared originals', () => {
  for (const change of [
    { bytes: 11 },
    { etag: 'other-etag' },
    { checksum: 'e'.repeat(64) },
  ]) {
    expect(() =>
      collectPublishedOriginals(teamId, [
        manifest(),
        { ...manifest(), objects: [{ ...original, ...change }] },
      ]),
    ).toThrow();
  }
});

it('refuses foreign, unversioned and oversized inventories', () => {
  for (const invalid of [
    [{ ...manifest(), teamId: 'cccccccccccccccccccccccc' }],
    [{ ...manifest(), objects: [{ ...original, versionId: undefined }] }],
    Array.from({ length: 129 }, manifest),
  ]) {
    expect(() => collectPublishedOriginals(teamId, invalid)).toThrow();
  }
});
