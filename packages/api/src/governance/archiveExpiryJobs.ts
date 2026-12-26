import { can } from '@hyperdx/common-utils/dist/governancePermissions';
import { z } from 'zod';

import {
  claimPreparedArchiveExpiryJob,
  publicArchiveExpiryJob,
} from '@/governance/archiveExpiryAdmission';
import { prepareOriginalArchiveExpiry } from '@/governance/archiveExpiryAuthority';
import { ArchiveExpiryNotDueError } from '@/governance/archiveExpiryErrors';
import { requeueArchiveExpiryJob } from '@/governance/archiveExpiryRecovery';
import type { HotRetentionActor } from '@/governance/hotRetentionJobs';
import { retentionJobBody } from '@/governance/hotRetentionJobs';
import { ensureStoragePolicy } from '@/governance/storagePolicy';
import { inspectArchiveBucketSafety } from '@/lake/archiveBucketSafety';
import { getOwnedArchiveManifest } from '@/lake/archiveEvidenceReader';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import { BaseError, StatusCode } from '@/utils/errors';
import { setBusinessContext } from '@/utils/instrumentation';

export const archiveExpiryStartBody = retentionJobBody
  .extend({
    pipelineId: z.string().regex(/^[a-f0-9]{24}$/),
    manifestId: z.string().uuid(),
  })
  .strict();

export function authorizeArchiveExpiry(
  actor: HotRetentionActor,
  permission: 'governance:manage' | 'audit:read',
) {
  setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
  if (!can(actor.role, permission))
    throw new BaseError(
      'Archive expiry access denied',
      StatusCode.FORBIDDEN,
      true,
      'Your team role does not permit this operation',
    );
}
function conflict(): never {
  throw new BaseError(
    'Archive expiry state changed',
    StatusCode.CONFLICT,
    true,
    'Refresh and review the current policy or job version before retrying',
  );
}
function unavailable(): never {
  throw new BaseError(
    'Original archive storage unavailable',
    StatusCode.SERVICE_UNAVAILABLE,
    true,
    'Exact original storage age and protection could not be observed; no deletion was authorized',
  );
}
function missing(): never {
  throw new BaseError(
    'Archive expiry resource missing',
    StatusCode.NOT_FOUND,
    true,
    'Original archive or expiry job was not found',
  );
}
async function observeBucket(
  configuration: ReturnType<typeof productionLakeConfigurationFromEnvironment>,
) {
  if (!configuration.enabled || configuration.catalogUrl) unavailable();
  const safety = await inspectArchiveBucketSafety(configuration);
  if (safety.versioning !== 'enabled' || safety.automaticExpiry !== 'none')
    unavailable();
}

export async function startTeamArchiveExpiry(
  actor: HotRetentionActor,
  rawBody: unknown,
) {
  authorizeArchiveExpiry(actor, 'governance:manage');
  const body = archiveExpiryStartBody.parse(rawBody);
  const policy = await ensureStoragePolicy(actor.teamId);
  if (
    policy.version !== body.expectedVersion ||
    policy.holds.length ||
    policy.mutation
  )
    conflict();
  const manifest = await getOwnedArchiveManifest(
    { teamId: actor.teamId, pipelineId: body.pipelineId },
    body.manifestId,
  );
  if (manifest == null) missing();
  const configuration = productionLakeConfigurationFromEnvironment();
  let authority: Awaited<ReturnType<typeof prepareOriginalArchiveExpiry>>;
  try {
    await observeBucket(configuration);
    authority = await prepareOriginalArchiveExpiry(
      actor.teamId,
      manifest,
      policy.archiveRetentionDays,
      configuration,
    );
  } catch (error) {
    if (error instanceof ArchiveExpiryNotDueError)
      throw new BaseError(
        'Original archive is not due for expiry',
        StatusCode.CONFLICT,
        true,
        'At least one original archive version has not reached retention age; no deletion was authorized',
      );
    unavailable();
  }
  return claimPreparedArchiveExpiryJob({
    teamId: actor.teamId,
    actorId: actor.actorId,
    role: actor.role,
    expectedVersion: body.expectedVersion,
    reason: body.reason,
    manifest,
    authority,
    ...(actor.parentCorrelationId
      ? { parentCorrelationId: actor.parentCorrelationId }
      : {}),
  });
}

export async function listTeamArchiveExpiryJobs(actor: HotRetentionActor) {
  authorizeArchiveExpiry(actor, 'audit:read');
  const jobs = await ArchiveExpiryJob.find({ teamId: actor.teamId })
    .sort({ createdAt: -1, jobId: -1 })
    .limit(50)
    .maxTimeMS(5000)
    .read('primary')
    .readConcern('majority');
  return { jobs: jobs.map(publicArchiveExpiryJob) };
}
export async function readTeamArchiveExpiryJob(
  actor: HotRetentionActor,
  jobId: string,
) {
  authorizeArchiveExpiry(actor, 'audit:read');
  z.string().uuid().parse(jobId);
  const job = await ArchiveExpiryJob.findOne({ teamId: actor.teamId, jobId })
    .maxTimeMS(5000)
    .read('primary')
    .readConcern('majority');
  if (job == null) missing();
  return publicArchiveExpiryJob(job);
}

export async function reconcileTeamArchiveExpiryJob(
  actor: HotRetentionActor,
  jobId: string,
  rawBody: unknown,
) {
  authorizeArchiveExpiry(actor, 'governance:manage');
  z.string().uuid().parse(jobId);
  const body = retentionJobBody.parse(rawBody);
  const job = await ArchiveExpiryJob.findOne({ teamId: actor.teamId, jobId })
    .select('+authority +workerId')
    .maxTimeMS(5000)
    .read('primary')
    .readConcern('majority');
  if (job == null) missing();
  if (
    job.version !== body.expectedVersion ||
    job.status !== 'reconciliation-required' ||
    job.workerId
  )
    conflict();
  const configuration = productionLakeConfigurationFromEnvironment();
  if (
    configuration.storageEndpoint !== job.authority.endpoint ||
    configuration.storageBucket !== job.authority.bucket
  )
    unavailable();
  try {
    await observeBucket(configuration);
  } catch {
    unavailable();
  }
  return requeueArchiveExpiryJob(
    { teamId: actor.teamId, actorId: actor.actorId, role: actor.role, ...body },
    jobId,
  );
}
