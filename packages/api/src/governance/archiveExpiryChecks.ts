import { randomUUID } from 'node:crypto';

import type { ClientSession } from 'mongoose';

import { ArchiveExpiryAuthoritySchema } from '@/governance/archiveExpiryAuthority';
import type { IArchiveExpiryJob } from '@/models/archiveExpiryJob';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import StoragePolicy from '@/models/storagePolicy';
import { auditExists } from '@/storage/teams';

export function checkedArchiveExpiryInventory(job: IArchiveExpiryJob) {
  const authority = ArchiveExpiryAuthoritySchema.parse(job.authority);
  if (
    authority.manifestHash.length !== 64 ||
    job.steps.length !== authority.objects.length ||
    job.steps.some((step, index) => step.index !== index)
  )
    throw new Error('Archive expiry step authority is incomplete');
  return authority;
}

/** The policy write serializes against hold changes and new publications. The
 * private nonce never changes the operator's reviewed policy version.
 */
export async function assertArchiveExpiryAuthority(
  job: IArchiveExpiryJob,
  session: ClientSession,
) {
  const authority = checkedArchiveExpiryInventory(job);
  const fenced = await StoragePolicy.updateOne(
    {
      teamId: job.teamId,
      version: job.policyVersion,
      'mutation.id': job.jobId,
      'mutation.action': 'expire',
      'mutation.signal': 'all',
      'holds.0': { $exists: false },
      archiveRetentionDays: job.retentionDays,
    },
    { $set: { archivePublicationNonce: randomUUID() } },
    { session },
  );
  if (fenced.matchedCount !== 1)
    throw new Error('Archive expiry policy fence changed');
  if (
    !(await auditExists(
      job.teamId,
      {
        correlationId: job.correlationId,
        outcome: 'pending',
        operation: 'storage.archive.expire',
        actorId: job.actorId,
        resourceType: 'archive_expiry_job',
        resourceId: job.jobId,
        fromVersion: job.policyVersion - 1,
        toVersion: job.policyVersion,
      },
      session,
    ))
  )
    throw new Error('Archive expiry audit authority changed');
  const owner = {
    team: job.teamId,
    pipeline: job.pipelineId,
    manifestId: job.manifestId,
  };
  if (
    !(await LakeExportManifestModel.exists({
      ...owner,
      version: 'clicksec-parquet-manifest-v2',
      writeClosed: true,
      manifestHash: authority.manifestHash,
      objects: {
        $all: authority.objects.map(object => ({ $elemMatch: object })),
      },
      $expr: { $eq: [{ $size: '$objects' }, authority.objects.length] },
    }).session(session))
  )
    throw new Error('Archive expiry manifest authority changed');
  if (
    await LakeExportManifestModel.exists({
      $nor: [owner],
      $or: authority.objects.map(object => ({
        objects: {
          $elemMatch: { key: object.key, versionId: object.versionId },
        },
      })),
    }).session(session)
  )
    throw new Error('Archive expiry original versions are shared');
  return authority;
}
