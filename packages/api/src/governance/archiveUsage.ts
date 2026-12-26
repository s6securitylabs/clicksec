import { z } from 'zod';

import { readArchiveExpiryState } from '@/governance/archiveExpiryStatus';
import { protectedArchiveAuthority } from '@/governance/archiveHoldProtection';
import { withinInspectionDeadline } from '@/governance/inspectionDeadline';
import { unsignedCount } from '@/governance/usageAccounting';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { headArchiveObject } from '@/lake/archiveStorage';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';

export function collectPublishedOriginals(teamId: string, raw: unknown) {
  const manifests = z.array(z.unknown()).max(128).parse(raw);
  type Original = ReturnType<
    typeof protectedArchiveAuthority
  >['objects'][number];
  const originals = new Map<string, Original>();
  let references = 0;
  for (const rawManifest of manifests) {
    const manifest = protectedArchiveAuthority(teamId, rawManifest);
    references += manifest.objects.length;
    if (references > 256)
      throw new Error('Published original inventory exceeds its bound');
    for (const object of manifest.objects) {
      const identity = `${object.key}\0${object.versionId}`;
      const prior = originals.get(identity);
      if (
        prior &&
        (prior.bytes !== object.bytes ||
          prior.etag !== object.etag ||
          prior.checksum !== object.checksum)
      )
        throw new Error('Published original references disagree');
      originals.set(identity, object);
    }
  }
  const objects = [...originals.values()];
  return {
    bytes: unsignedCount.parse(
      objects
        .reduce((total, object) => total + BigInt(object.bytes), 0n)
        .toString(),
    ),
    objects,
    manifests: manifests.length,
  };
}

/** Published data originals only. Unpublished objects, replacements, metadata
 * and shared catalog storage have separate, currently unknown denominators.
 */
export async function readPublishedArchiveUsage(teamId: string) {
  const configuration = productionLakeConfigurationFromEnvironment();
  if (
    ![
      configuration.storageEndpoint,
      configuration.storageBucket,
      configuration.storageAccessKey,
      configuration.storageSecretKey,
    ].every(Boolean)
  )
    throw new Error('Published original observation is unavailable');
  const deadline = Date.now() + 45_000;
  const rows = await withinInspectionDeadline(deadline, () =>
    LakeExportManifestModel.find({ team: teamId })
      .select('pipeline manifestId')
      .limit(129)
      .maxTimeMS(45_000)
      .lean()
      .exec(),
  );
  if (rows.length > 128)
    throw new Error('Published original inventory exceeds its bound');
  const manifests: unknown[] = [];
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
      throw new Error('Published originals are expiring');
    manifests.push(manifest);
  }
  const measured = collectPublishedOriginals(teamId, manifests);
  for (const object of measured.objects) {
    const head = await withinInspectionDeadline(deadline, () =>
      headArchiveObject(configuration, object.key, object.versionId),
    );
    if (
      !head ||
      head.versionId !== object.versionId ||
      head.etag !== object.etag ||
      head.bytes !== object.bytes
    )
      throw new Error('Published original version could not be measured');
  }
  return {
    bytes: measured.bytes,
    originalVersions: measured.objects.length,
    manifests: measured.manifests,
    observedAt: new Date().toISOString(),
    scope: 'published-native-original-versions' as const,
  };
}
