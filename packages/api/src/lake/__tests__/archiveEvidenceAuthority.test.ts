import {
  getOwnedArchiveManifest,
  resolveArchiveEvidence,
} from '@/lake/archiveEvidenceReader';
import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
};
const manifestId = '70000000-0000-4000-8000-000000000011';
function stored(
  writeClosed: boolean,
  version = 'clicksec-parquet-manifest-v1',
  pinned = false,
) {
  const value = new LakeExportManifestModel({
    team: owner.teamId,
    pipeline: owner.pipelineId,
    version,
    manifestId,
    manifestHash: '1'.repeat(64),
    identityVersion: 'clicksec.event-id.v1',
    identityHash: '2'.repeat(64),
    schemaHash: '3'.repeat(64),
    rowCount: 1,
    totalBytes: 100,
    writeClosed,
    objects: [
      {
        key: `${deriveParquetOwnerPrefix(owner)}/exports/owned/part.parquet`,
        checksum: '4'.repeat(64),
        bytes: 100,
        ...(pinned
          ? { versionId: 'original-version', etag: '"original-etag"' }
          : {}),
      },
    ],
  });
  const query = LakeExportManifestModel.findOne();
  jest.spyOn(query, 'exec').mockResolvedValue(value);
  jest.spyOn(LakeExportManifestModel, 'findOne').mockReturnValue(query);
}
describe('strict persisted archive authority', () => {
  afterEach(() => jest.restoreAllMocks());
  it('projects authenticated ownership even when called with a larger case reference', async () => {
    stored(true);
    const caseInput = { ...owner, manifestId, eventIds: ['5'.repeat(64)] };
    await expect(
      getOwnedArchiveManifest(caseInput, manifestId),
    ).resolves.toEqual(
      expect.objectContaining({ ...owner, manifestId, writeClosed: true }),
    );
  });
  it('refuses to invent a closed cohort receipt for persisted false authority', async () => {
    stored(false);
    await expect(getOwnedArchiveManifest(owner, manifestId)).rejects.toThrow();
    await expect(
      resolveArchiveEvidence({
        ...owner,
        manifestId,
        signal: 'logs',
        eventIds: ['5'.repeat(64)],
      }),
    ).resolves.toEqual({ status: 'unavailable', rows: [] });
  });
  it('requires every v2 object pin and preserves exact stored versions for case readers', async () => {
    stored(true, 'clicksec-parquet-manifest-v2');
    await expect(getOwnedArchiveManifest(owner, manifestId)).rejects.toThrow();
    stored(true, 'clicksec-parquet-manifest-v2', true);
    await expect(
      getOwnedArchiveManifest(owner, manifestId),
    ).resolves.toMatchObject({
      version: 'clicksec-parquet-manifest-v2',
      objects: [{ versionId: 'original-version', etag: '"original-etag"' }],
    });
  });
});
