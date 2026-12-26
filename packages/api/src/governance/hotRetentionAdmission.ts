import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import { z } from 'zod';

import { auditReason, beginAudit, completeAudit } from '@/governance/audit';
import { assertNoActiveStorageReplay } from '@/governance/storageReplayProtection';
import HotRetentionJob, {
  type IHotRetentionJob,
} from '@/models/hotRetentionJob';
import StoragePolicy from '@/models/storagePolicy';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { BaseError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const prepared = z
  .object({
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    actorId: z.string().regex(/^[a-f0-9]{24}$/),
    role: z.enum(['owner', 'admin']),
    parentCorrelationId: z.string().uuid().optional(),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine(value => auditReason(value) === value),
    expectedVersion: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER - 1),
    retentionDays: z.number().int().min(1).max(3650),
    cutoffNanos: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,18})$/)
      .refine(value => BigInt(value) <= (1n << 63n) - 1n),
    authority: z
      .object({
        host: z
          .string()
          .url()
          .refine(value => {
            const url = new URL(value);
            return (
              ['http:', 'https:'].includes(url.protocol) &&
              !url.username &&
              !url.password &&
              !url.hash &&
              !url.search
            );
          }),
        database: z.string().regex(/^clicksec_[a-f0-9]{24}_[a-f0-9]{16}$/),
        tables: z
          .array(
            z
              .object({
                name: z.enum(managedHotTables),
                uuid: z
                  .string()
                  .uuid()
                  .refine(
                    value => value !== '00000000-0000-0000-0000-000000000000',
                  ),
              })
              .strict(),
          )
          .length(managedHotTables.length),
      })
      .strict(),
  })
  .strict()
  .refine(
    input =>
      input.authority.database.startsWith(`clicksec_${input.teamId}_`) &&
      input.authority.tables.map(table => table.name).join('\0') ===
        managedHotTables.join('\0') &&
      new Set(input.authority.tables.map(table => table.uuid)).size ===
        managedHotTables.length,
  );
const jobs = getCounter('hyperdx.governance.hot_retention_jobs', {
  description: 'Durable hot retention work by bounded transition and outcome.',
});
export function publicHotRetentionJob(job: IHotRetentionJob) {
  return {
    jobId: job.jobId,
    version: job.version,
    status: job.status,
    retentionDays: job.retentionDays,
    cutoffNanos: job.cutoffNanos,
    createdAt: job.createdAt.toISOString(),
    ...(job.completedAt ? { completedAt: job.completedAt.toISOString() } : {}),
    steps: job.steps.map(step => ({ table: step.table, state: step.state })),
  };
}
function conflict(): never {
  throw new BaseError(
    'Retention admission conflict',
    StatusCode.CONFLICT,
    true,
    'Storage policy is stale, held, or busy',
  );
}

/** Internal prepared authority only. Public callers supply a reviewed version
 * and reason; the server separately observes private storage and its clock.
 */
export async function claimPreparedHotRetentionJob(raw: unknown) {
  const input = prepared.parse(raw);
  setBusinessContext({ teamId: input.teamId, userId: input.actorId });
  const jobId = randomUUID();
  const correlationId = await beginAudit({
    teamId: input.teamId,
    actorId: input.actorId,
    role: input.role,
    ...(input.parentCorrelationId
      ? { parentCorrelationId: input.parentCorrelationId }
      : {}),
    reason: input.reason,
    permission: 'governance:manage',
    operation: 'storage.retention.run',
    resource: {
      type: 'hot_retention_job',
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
            teamId: input.teamId,
            version: input.expectedVersion,
            hotRetentionDays: input.retentionDays,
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
        await assertNoActiveStorageReplay(input.teamId, session);
        await HotRetentionJob.create(
          [
            {
              teamId: input.teamId,
              actorId: input.actorId,
              role: input.role,
              reason: input.reason,
              jobId,
              correlationId,
              version: 1,
              policyVersion: policy.version,
              status: 'queued',
              cutoffNanos: input.cutoffNanos,
              retentionDays: input.retentionDays,
              createdAt,
              authority: input.authority,
              steps: input.authority.tables.map(table => ({
                table: table.name,
                attemptId: randomUUID(),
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
    return publicHotRetentionJob(
      await HotRetentionJob.findOne({ teamId: input.teamId, jobId }).orFail(),
    );
  } catch (error) {
    jobs.add(1, { transition: 'admission', outcome: 'refused' });
    if (error instanceof BaseError && error.statusCode < 500)
      await completeAudit(input.teamId, correlationId, error.statusCode);
    throw error;
  } finally {
    await session.endSession();
  }
}
