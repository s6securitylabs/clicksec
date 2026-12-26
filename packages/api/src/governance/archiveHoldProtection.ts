import { withinInspectionDeadline } from '@/governance/inspectionDeadline';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { RestoreManifestAuthoritySchema } from '@/lake/archivePersistedContracts';
import { headArchiveObject } from '@/lake/archiveStorage';
import type { ProductionLakeConfiguration } from '@/lake/productionLakeReader';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import Pipeline from '@/models/pipeline';

export function protectedArchiveAuthority(teamId: string, raw: unknown) {
  const manifest = RestoreManifestAuthoritySchema.parse(raw);
  if (
    manifest.teamId !== teamId ||
    manifest.version !== 'clicksec-parquet-manifest-v2'
  )
    throw new Error('Archive lacks owned original version protection');
  return {
    ...manifest,
    objects: manifest.objects.map(object => {
      if (
        object.versionId == null ||
        object.etag == null ||
        object.key
          .split('/')
          .some(part => part === '' || part === '.' || part === '..')
      )
        throw new Error('Archive lacks exact object version authority');
      return { ...object, versionId: object.versionId, etag: object.etag };
    }),
  };
}

/** Bound the synchronous inspection; large inventories require a recorded sweep. */
export async function inspectArchiveHoldProtection(
  teamId: string,
  configuration: ProductionLakeConfiguration,
) {
  // Shared Iceberg objects need catalog snapshot-reference protection, not raw S3 deletion.
  const deadline = Date.now() + 45_000;
  if (
    configuration.catalogUrl ||
    (await withinInspectionDeadline(deadline, async () =>
      Pipeline.exists({ team: teamId, 'destinations.kind': 'lake-firehose' }),
    ))
  )
    throw new Error('Catalog snapshot retention protection is unavailable');
  const rows = await withinInspectionDeadline(deadline, () =>
    LakeExportManifestModel.find({ team: teamId })
      .select('pipeline manifestId')
      .limit(129)
      .maxTimeMS(45_000)
      .lean()
      .exec(),
  );
  if (rows.length > 128)
    throw new Error('Archive protection inspection exceeds its bound');
  let objects = 0;
  let manifests = 0;
  for (const row of rows) {
    const manifest = protectedArchiveAuthority(
      teamId,
      await withinInspectionDeadline(deadline, () =>
        getOwnedArchiveManifest(
          { teamId, pipelineId: row.pipeline.toString() },
          row.manifestId,
        ),
      ),
    );
    const expiry = await withinInspectionDeadline(deadline, () =>
      readArchiveExpiryState(manifest),
    );
    if (expiry === 'expired') continue;
    if (expiry !== 'available')
      throw new Error('Original archive expiry is still in progress');
    manifests += 1;
    objects += manifest.objects.length;
    if (objects > 256)
      throw new Error('Archive protection inspection exceeds its object bound');
    for (const object of manifest.objects) {
      const head = await withinInspectionDeadline(deadline, () =>
        headArchiveObject(configuration, object.key, object.versionId),
      );
      if (
        !head ||
        head.versionId !== object.versionId ||
        head.etag !== object.etag ||
        head.bytes !== object.bytes ||
        head.encryption === 'unknown'
      )
        throw new Error(
          'Original archive object protection could not be observed',
        );
    }
  }
  return {
    manifests,
    objects,
    observedAt: new Date().toISOString(),
  };
}
import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
