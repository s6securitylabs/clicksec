import mongoose from 'mongoose';
import { z } from 'zod';

import { completeAudit } from '@/governance/audit';
import { publicHotRetentionJob } from '@/governance/hotRetentionAdmission';
import HotRetentionJob from '@/models/hotRetentionJob';
import StoragePolicy from '@/models/storagePolicy';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const identity = z
  .object({
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    jobId: z.string().uuid(),
    workerId: z.string().uuid(),
  })
  .strict();
const completions = getCounter('hyperdx.governance.hot_retention_completions', {
  description: 'Audited hot retention completion outcomes.',
});

export async function claimHotRetentionJob(
  teamId: string,
  jobId: string,
  workerId: string,
) {
  identity.parse({ teamId, jobId, workerId });
  const now = new Date();
  const job = await HotRetentionJob.findOneAndUpdate(
    {
      teamId,
      jobId,
      status: { $in: ['queued', 'running'] },
      $or: [{ workerId: { $exists: false } }, { workerUntil: { $lte: now } }],
    },
    {
      $set: {
        workerId,
        workerUntil: new Date(now.getTime() + 60_000),
        status: 'running',
      },
      $inc: { version: 1 },
    },
    { new: true, writeConcern: { w: 'majority' } },
  ).select('+authority +workerId +workerUntil');
  if (job) setBusinessContext({ teamId, userId: job.actorId });
  return job;
}

/** The physical worker supplies receipts first. This transaction removes the
 * durable destructive fence only with all eight receipts and the audit outcome.
 */
export async function completeHotRetentionJob(
  teamId: string,
  jobId: string,
  workerId: string,
) {
  identity.parse({ teamId, jobId, workerId });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const job = await HotRetentionJob.findOne({ teamId, jobId })
          .session(session)
          .orFail();
        setBusinessContext({ teamId, userId: job.actorId });
        if (job.status === 'complete') return;
        const completedAt = new Date();
        const claimed = await HotRetentionJob.updateOne(
          {
            teamId,
            jobId,
            workerId,
            workerUntil: { $gt: completedAt },
            status: { $in: ['queued', 'running', 'reconciliation-required'] },
            steps: { $not: { $elemMatch: { state: { $ne: 'complete' } } } },
            $expr: { $eq: [{ $size: '$steps' }, managedHotTables.length] },
          },
          {
            $set: { status: 'complete', completedAt },
            $inc: { version: 1 },
            $unset: { workerId: 1, workerUntil: 1 },
          },
          { session },
        );
        if (claimed.modifiedCount !== 1)
          throw new Error('Retention receipts or lease are unavailable');
        const released = await StoragePolicy.updateOne(
          {
            teamId,
            version: job.policyVersion,
            'mutation.id': jobId,
            'mutation.signal': 'all',
            'holds.0': { $exists: false },
          },
          { $unset: { mutation: 1 }, $inc: { version: 1 } },
          { session },
        );
        if (released.modifiedCount !== 1)
          throw new Error('Retention policy fence changed');
        await completeAudit(teamId, job.correlationId, 200, session);
      },
      { writeConcern: { w: 'majority' } },
    );
    completions.add(1, { outcome: 'complete' });
    return publicHotRetentionJob(
      await HotRetentionJob.findOne({ teamId, jobId }).orFail(),
    );
  } catch (error) {
    completions.add(1, { outcome: 'unresolved' });
    throw error;
  } finally {
    await session.endSession();
  }
}
