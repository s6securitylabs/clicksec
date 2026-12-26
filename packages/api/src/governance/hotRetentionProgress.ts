import mongoose from 'mongoose';
import { z } from 'zod';

import { assertHotRetentionAuthority } from '@/governance/hotRetentionAuthority';
import { HotRetentionReceiptSchema } from '@/governance/hotRetentionReceipts';
import HotRetentionJob from '@/models/hotRetentionJob';
import { getCounter } from '@/utils/instrumentation';

export { requeueObservedHotRetentionJob } from '@/governance/hotRetentionRecovery';

const identity = z
  .object({
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    jobId: z.string().uuid(),
    workerId: z.string().uuid(),
  })
  .strict();
const transitions = getCounter('hyperdx.governance.hot_retention_transitions', {
  description: 'Durable retention transitions by bounded state.',
});
async function ownedLease(
  teamId: string,
  jobId: string,
  workerId: string,
  session: mongoose.ClientSession,
) {
  identity.parse({ teamId, jobId, workerId });
  const job = await HotRetentionJob.findOne({
    teamId,
    jobId,
    workerId,
    status: 'running',
    workerUntil: { $gt: new Date() },
  })
    .select('+workerId +workerUntil')
    .session(session)
    .orFail();
  await assertHotRetentionAuthority(job, session);
  return job;
}

/** Internal physical receipt only: the public request never provides it. */
export async function recordHotRetentionStep(
  teamId: string,
  jobId: string,
  workerId: string,
  attemptId: string,
  rawReceipt: unknown,
) {
  z.string().uuid().parse(attemptId);
  const receipt = HotRetentionReceiptSchema.parse(rawReceipt);
  if (receipt.expiredRows !== '0')
    throw new Error('Retention expired rows remain');
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const job = await ownedLease(teamId, jobId, workerId, session);
        const step = job.steps.find(value => value.state !== 'complete');
        if (!step || step.state !== 'submitted' || step.attemptId !== attemptId)
          throw new Error('Retention receipt does not own the submitted step');
        const result = await HotRetentionJob.updateOne(
          {
            teamId,
            jobId,
            version: job.version,
            workerId,
            workerUntil: { $gt: new Date() },
            steps: { $elemMatch: { attemptId, state: 'submitted' } },
          },
          {
            $set: {
              'steps.$.state': 'complete',
              'steps.$.completedAt': new Date(),
              ...(receipt.mutationId
                ? { 'steps.$.mutationId': receipt.mutationId }
                : {}),
            },
            $inc: { version: 1 },
          },
          { session },
        );
        if (result.modifiedCount !== 1)
          throw new Error('Retention receipt ownership changed');
      },
      { writeConcern: { w: 'majority' } },
    );
    transitions.add(1, { state: 'step-complete' });
  } finally {
    await session.endSession();
  }
}

export async function markHotRetentionUnresolved(
  teamId: string,
  jobId: string,
  workerId: string,
) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const job = await ownedLease(teamId, jobId, workerId, session);
        const result = await HotRetentionJob.updateOne(
          { teamId, jobId, workerId, version: job.version },
          {
            $set: { status: 'reconciliation-required' },
            $unset: { workerId: 1, workerUntil: 1 },
            $inc: { version: 1 },
          },
          { session },
        );
        if (result.modifiedCount !== 1)
          throw new Error('Retention recovery ownership changed');
      },
      { writeConcern: { w: 'majority' } },
    );
    transitions.add(1, { state: 'reconciliation-required' });
  } finally {
    await session.endSession();
  }
}
