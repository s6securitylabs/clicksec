import mongoose from 'mongoose';
import { z } from 'zod';

import HotRetentionJob from '@/models/hotRetentionJob';
import StoragePolicy from '@/models/storagePolicy';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { auditExists } from '@/storage/teams';
import { setBusinessContext } from '@/utils/instrumentation';

const intent = z
  .object({
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    jobId: z.string().uuid(),
    workerId: z.string().uuid(),
    table: z.enum(managedHotTables),
    attemptId: z.string().uuid(),
    validUntilNanos: z
      .string()
      .regex(/^[1-9][0-9]{0,18}$/)
      .refine(value => BigInt(value) <= (1n << 63n) - 1n),
  })
  .strict();

/** Pin a majority-committed attempt before its external request. Recovery
 * observes submitted attempts; it cannot treat them as unsubmitted or replay
 * their command just because a response was lost.
 */
export async function submitHotRetentionStep(
  teamId: string,
  jobId: string,
  workerId: string,
  table: string,
  attemptId: string,
  validUntilNanos: string,
) {
  intent.parse({ teamId, jobId, workerId, table, attemptId, validUntilNanos });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const now = new Date();
        const job = await HotRetentionJob.findOne({
          teamId,
          jobId,
          workerId,
          workerUntil: { $gt: now },
          status: 'running',
        })
          .select('+workerId +workerUntil')
          .session(session)
          .orFail();
        setBusinessContext({ teamId, userId: job.actorId });
        const first = job.steps.find(step => step.state !== 'complete');
        if (
          !first ||
          first.table !== table ||
          first.attemptId !== attemptId ||
          first.state !== 'planned'
        )
          throw new Error(
            'Retention submission does not own the next planned step',
          );
        const policy = await StoragePolicy.exists({
          teamId,
          version: job.policyVersion,
          'mutation.id': jobId,
          'mutation.signal': 'all',
          'holds.0': { $exists: false },
        }).session(session);
        const audit = await auditExists(
          teamId,
          {
            correlationId: job.correlationId,
            actorId: job.actorId,
            operation: 'storage.retention.run',
            resourceId: jobId,
            outcome: 'pending',
          },
          session,
        );
        if (!policy || !audit)
          throw new Error('Retention policy or audit authority is unavailable');
        const result = await HotRetentionJob.updateOne(
          {
            teamId,
            jobId,
            workerId,
            version: job.version,
            workerUntil: { $gt: now },
            steps: { $elemMatch: { table, attemptId, state: 'planned' } },
          },
          {
            $set: {
              'steps.$.state': 'submitted',
              'steps.$.submittedAt': now,
              'steps.$.validUntilNanos': validUntilNanos,
            },
            $inc: { version: 1 },
          },
          { session },
        );
        if (result.modifiedCount !== 1)
          throw new Error('Retention attempt ownership changed');
      },
      { writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
}
