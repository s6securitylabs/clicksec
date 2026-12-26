import { ArchiveExpiryAuthoritySchema } from '@/governance/archiveExpiryContract';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import type { LakeExportManifestAuthority } from '@/models/lakeExportManifest';
import { finishedAuditExists } from '@/storage/teams';
import { setBusinessContext } from '@/utils/instrumentation';

/** Only an audited, complete original-version receipt establishes expiry.
 * Interrupted or contradictory metadata never claims absence of evidence.
 */
export async function readArchiveExpiryState(
  manifest: LakeExportManifestAuthority,
): Promise<'available' | 'expiring' | 'expired'> {
  setBusinessContext({ teamId: manifest.teamId });
  const job = await ArchiveExpiryJob.findOne({
    teamId: manifest.teamId,
    pipelineId: manifest.pipelineId,
    manifestId: manifest.manifestId,
  })
    .select('+authority')
    .read('primary')
    .readConcern('majority')
    .maxTimeMS(5000)
    .lean();
  if (job == null) return 'available';
  const authority = ArchiveExpiryAuthoritySchema.parse(job.authority);
  if (
    manifest.version !== 'clicksec-parquet-manifest-v2' ||
    !manifest.writeClosed ||
    authority.manifestHash !== manifest.manifestHash ||
    authority.retentionDays !== job.retentionDays ||
    !Number.isSafeInteger(job.policyVersion) ||
    job.policyVersion < 2 ||
    manifest.objects.length !== authority.objects.length ||
    authority.objects.some((object, index) => {
      const pin = manifest.objects.at(index);
      return (
        pin == null ||
        pin.key !== object.key ||
        pin.versionId !== object.versionId ||
        pin.etag !== object.etag ||
        pin.bytes !== object.bytes ||
        pin.checksum !== object.checksum
      );
    }) ||
    job.steps.length !== authority.objects.length ||
    job.steps.some(
      (step, index) =>
        step.index !== index ||
        !['planned', 'submitted', 'complete'].includes(step.state),
    )
  )
    throw new Error('Archive expiry tombstone authority changed');
  if (job.status !== 'complete') {
    if (!['queued', 'running', 'reconciliation-required'].includes(job.status))
      throw new Error('Archive expiry status is unsupported');
    return 'expiring';
  }
  if (
    job.completedAt == null ||
    !Number.isFinite(job.completedAt.getTime()) ||
    job.steps.some(step => step.state !== 'complete')
  )
    throw new Error('Archive expiry receipt is incomplete');
  if (
    !(await finishedAuditExists(job.teamId, {
      correlationId: job.correlationId,
      actorId: job.actorId,
      operation: 'storage.archive.expire',
      resourceType: 'archive_expiry_job',
      resourceId: job.jobId,
      fromVersion: job.policyVersion - 1,
      toVersion: job.policyVersion,
      outcome: 'allowed',
      statusCode: 200,
    }))
  )
    throw new Error('Archive expiry audit receipt is incomplete');
  return 'expired';
}
