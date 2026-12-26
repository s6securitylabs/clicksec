import {
  inspectArchiveHoldProtection,
  protectedArchiveAuthority,
} from '@/governance/archiveHoldProtection';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import Pipeline from '@/models/pipeline';

const teamId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const authority = () => ({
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
  objects: [
    {
      key: `${deriveParquetOwnerPrefix({ teamId })}/exports/owned/part-000.parquet`,
      checksum: 'd'.repeat(64),
      bytes: 10,
      versionId: 'exact-original-version',
      etag: 'exact-original-etag',
    },
  ],
});
it('admits only the owned immutable version authority', () => {
  expect(
    protectedArchiveAuthority(teamId, authority()).objects.at(0)?.versionId,
  ).toBe('exact-original-version');
});
it.each([
  { version: 'clicksec-parquet-manifest-v1' },
  { teamId: 'bbbbbbbbbbbbbbbbbbbbbbbb' },
  { objects: [{ ...authority().objects[0], versionId: undefined }] },
  { objects: [{ ...authority().objects[0], etag: undefined }] },
  {
    objects: [
      { ...authority().objects[0], key: 'warehouse/shared/data.parquet' },
    ],
  },
])('refuses legacy, foreign, incomplete or shared object authority', change => {
  expect(() =>
    protectedArchiveAuthority(teamId, { ...authority(), ...change }),
  ).toThrow();
});

it('refuses catalog writer state before inspecting native Parquet inventory, even without a catalog URL', async () => {
  const configured = jest.spyOn(Pipeline, 'exists').mockResolvedValue({
    _id: new Types.ObjectId(),
  });
  const inventory = jest
    .spyOn(LakeExportManifestModel, 'find')
    .mockImplementation(() => {
      throw new Error('Native Parquet inventory was inspected');
    });
  try {
    await expect(
      inspectArchiveHoldProtection(teamId, {
        enabled: true,
        staleAfterMs: 60000,
        observationPrecisionMs: 15000,
      }),
    ).rejects.toThrow('Catalog snapshot retention protection is unavailable');
    expect(configured).toHaveBeenCalledWith({
      team: teamId,
      'destinations.kind': 'lake-firehose',
    });
  } finally {
    configured.mockRestore();
    inventory.mockRestore();
  }
});
import { Types } from 'mongoose';
