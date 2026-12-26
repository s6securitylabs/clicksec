import mongoose from 'mongoose';
import { z } from 'zod';

import { auditReason, beginAudit, completeAudit } from '@/governance/audit';
import { publicHotRetentionJob } from '@/governance/hotRetentionAdmission';
import { assertHotRetentionAuthority } from '@/governance/hotRetentionAuthority';
import {
  hotRetentionCancellationAttempts,
  retentionCancellationAttemptSchema,
} from '@/governance/hotRetentionCancellationAuthority';
import HotRetentionJob from '@/models/hotRetentionJob';
import StoragePolicy from '@/models/storagePolicy';
import { BaseError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

export { hotRetentionCancellationAttempts } from '@/governance/hotRetentionCancellationAuthority';
const actorSchema = z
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
  })
  .strict();
const observationSchema = z
  .object({
    host: z.string().url(),
    attempts: z.array(retentionCancellationAttemptSchema).max(136),
  })
  .strict();
const cancellations = getCounter(
  'hyperdx.governance.hot_retention_cancellations',
  {
    description: 'Reasoned cancellation outcomes after physical request drain.',
  },
);
function conflict(): never {
  throw new BaseError(
    'Retention cancellation conflict',
    StatusCode.CONFLICT,
    true,
    'The interrupted run or its physical request drain changed; its storage fence remains',
  );
}

/** Private observations only. The public caller supplies neither storage
 * authority nor receipts. Partial deletion is preserved, never called complete.
 */
export async function cancelObservedHotRetentionJob(
  rawActor: unknown,
  jobId: string,
  rawObserved: unknown,
) {
  const actor = actorSchema.parse(rawActor);
  const observed = observationSchema.parse(rawObserved);
  z.string().uuid().parse(jobId);
  setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
  const prior = await HotRetentionJob.findOne({
    teamId: actor.teamId,
    jobId,
    version: actor.expectedVersion,
    status: 'reconciliation-required',
    workerId: { $exists: false },
    workerUntil: { $exists: false },
  });
  if (!prior) conflict();
  const correlationId = await beginAudit({
    ...actor,
    parentCorrelationId: prior.correlationId,
    permission: 'governance:manage',
    operation: 'storage.retention.cancel',
    resource: {
      type: 'hot_retention_job',
      id: jobId,
      fromVersion: prior.version,
      toVersion: prior.version + 1,
    },
  });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const job = await HotRetentionJob.findOne({
          teamId: actor.teamId,
          jobId,
          version: actor.expectedVersion,
          status: 'reconciliation-required',
          workerId: { $exists: false },
          workerUntil: { $exists: false },
        })
          .select('+authority')
          .session(session);
        if (!job) conflict();
        await assertHotRetentionAuthority(job, session);
        if (
          observed.host !== job.authority.host ||
          JSON.stringify(observed.attempts) !==
            JSON.stringify(hotRetentionCancellationAttempts(job))
        )
          conflict();
        const changed = await HotRetentionJob.updateOne(
          {
            teamId: actor.teamId,
            jobId,
            version: job.version,
            status: 'reconciliation-required',
            workerId: { $exists: false },
            workerUntil: { $exists: false },
          },
          {
            $set: { status: 'cancelled', completedAt: new Date() },
            $inc: { version: 1 },
          },
          { session },
        );
        if (changed.modifiedCount !== 1) conflict();
        const released = await StoragePolicy.updateOne(
          {
            teamId: actor.teamId,
            version: job.policyVersion,
            'mutation.id': jobId,
            'mutation.signal': 'all',
            'holds.0': { $exists: false },
          },
          { $unset: { mutation: 1 }, $inc: { version: 1 } },
          { session },
        );
        if (released.modifiedCount !== 1) conflict();
        await completeAudit(actor.teamId, job.correlationId, 409, session);
        await completeAudit(actor.teamId, correlationId, 200, session);
      },
      { writeConcern: { w: 'majority' } },
    );
    cancellations.add(1, { outcome: 'cancelled' });
    return publicHotRetentionJob(
      await HotRetentionJob.findOne({ teamId: actor.teamId, jobId }).orFail(),
    );
  } catch (error) {
    cancellations.add(1, { outcome: 'unresolved' });
    throw error;
  } finally {
    await session.endSession();
  }
}
