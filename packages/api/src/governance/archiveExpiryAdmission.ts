import { randomUUID } from 'node:crypto';

import { ArchiveExpiryJobSchema } from '@hyperdx/common-utils/dist/governanceArchiveExpiry';
import mongoose from 'mongoose';
import { z } from 'zod';

import { ArchiveExpiryAuthoritySchema } from '@/governance/archiveExpiryAuthority';
import { auditReason, beginAudit, completeAudit } from '@/governance/audit';
import { assertNoActiveStorageReplay } from '@/governance/storageReplayProtection';
import { RestoreManifestAuthoritySchema } from '@/lake/archivePersistedContracts';
import { canonicalArchiveValue } from '@/lake/archiveSignals';
import ArchiveExpiryJob, {
  type IArchiveExpiryJob,
} from '@/models/archiveExpiryJob';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import StoragePolicy from '@/models/storagePolicy';
import { BaseError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const prepared = z
  .object({
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    actorId: z.string().regex(/^[a-f0-9]{24}$/),
    role: z.enum(['owner', 'admin']),
    expectedVersion: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER - 1),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine(value => auditReason(value) === value),
    parentCorrelationId: z.string().uuid().optional(),
    manifest: RestoreManifestAuthoritySchema,
    authority: ArchiveExpiryAuthoritySchema,
  })
  .strict()
  .refine(
    input =>
      input.teamId === input.manifest.teamId &&
      input.manifest.version === 'clicksec-parquet-manifest-v2' &&
      input.manifest.manifestHash === input.authority.manifestHash &&
      canonicalArchiveValue(input.manifest.objects) ===
        canonicalArchiveValue(input.authority.objects),
  );
const jobs = getCounter('hyperdx.governance.archive_expiry_jobs', {
  description: 'Original archive expiry transitions and bounded outcomes.',
});
export function publicArchiveExpiryJob(job: IArchiveExpiryJob) {
  return ArchiveExpiryJobSchema.parse({
    jobId: job.jobId,
    pipelineId: job.pipelineId,
    manifestId: job.manifestId,
    version: job.version,
    status: job.status,
    retentionDays: job.retentionDays,
    createdAt: job.createdAt.toISOString(),
    ...(job.completedAt ? { completedAt: job.completedAt.toISOString() } : {}),
    steps: job.steps.map(step => ({ index: step.index, state: step.state })),
  });
}
function conflict(): never {
  throw new BaseError(
    'Archive expiry admission conflict',
    StatusCode.CONFLICT,
    true,
    'Original archive authority or storage policy is stale, shared, held or busy',
  );
}

/** Server-prepared exact authority only; public callers cannot submit pins,
 * storage endpoints, clocks, credentials or private observations.
 */
export async function claimPreparedArchiveExpiryJob(raw: unknown) {
  const input = prepared.parse(raw);
  const { teamId } = input;
  setBusinessContext({ teamId, userId: input.actorId });
  const jobId = randomUUID();
  const correlationId = await beginAudit({
    teamId,
    actorId: input.actorId,
    role: input.role,
    reason: input.reason,
    permission: 'governance:manage',
    operation: 'storage.archive.expire',
    ...(input.parentCorrelationId
      ? { parentCorrelationId: input.parentCorrelationId }
      : {}),
    resource: {
      type: 'archive_expiry_job',
      id: jobId,
      fromVersion: input.expectedVersion,
      toVersion: input.expectedVersion + 1,
    },
  });
  const session = await mongoose.startSession();
  try {
    const createdAt = new Date();
    await session.withTransaction(
      async () => {
        const policy = await StoragePolicy.findOneAndUpdate(
          {
            teamId,
            version: input.expectedVersion,
            archiveRetentionDays: input.authority.retentionDays,
            'holds.0': { $exists: false },
            mutation: { $exists: false },
          },
          {
            $set: {
              mutation: {
                id: jobId,
                action: 'expire',
                signal: 'all',
                actorId: input.actorId,
                startedAt: createdAt,
              },
            },
            $inc: { version: 1 },
          },
          { new: true, session },
        );
        if (!policy) conflict();
        await assertNoActiveStorageReplay(teamId, session);
        const owner = {
          team: teamId,
          pipeline: input.manifest.pipelineId,
          manifestId: input.manifest.manifestId,
        };
        if (
          !(await LakeExportManifestModel.exists({
            ...owner,
            version: 'clicksec-parquet-manifest-v2',
            writeClosed: true,
            manifestHash: input.authority.manifestHash,
            objects: {
              $all: input.authority.objects.map(object => ({
                $elemMatch: object,
              })),
            },
            $expr: {
              $eq: [{ $size: '$objects' }, input.authority.objects.length],
            },
          }).session(session))
        )
          conflict();
        if (
          await LakeExportManifestModel.exists({
            $nor: [owner],
            $or: input.authority.objects.map(object => ({
              objects: {
                $elemMatch: { key: object.key, versionId: object.versionId },
              },
            })),
          }).session(session)
        )
          conflict();
        await ArchiveExpiryJob.create(
          [
            {
              teamId,
              pipelineId: input.manifest.pipelineId,
              manifestId: input.manifest.manifestId,
              jobId,
              actorId: input.actorId,
              role: input.role,
              reason: input.reason,
              correlationId,
              version: 1,
              policyVersion: policy.version,
              createdAt,
              retentionDays: input.authority.retentionDays,
              status: 'queued',
              authority: input.authority,
              steps: input.authority.objects.map((_object, index) => ({
                index,
                state: 'planned',
              })),
            },
          ],
          { session },
        );
      },
      { writeConcern: { w: 'majority' } },
    );
    jobs.add(1, { transition: 'admission', outcome: 'queued' });
    return publicArchiveExpiryJob(
      await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail(),
    );
  } catch (error) {
    jobs.add(1, { transition: 'admission', outcome: 'refused' });
    if (error instanceof BaseError && error.statusCode < 500)
      await completeAudit(teamId, correlationId, error.statusCode);
    throw error;
  } finally {
    await session.endSession();
  }
}
