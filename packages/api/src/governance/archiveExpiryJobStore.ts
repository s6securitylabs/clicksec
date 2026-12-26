import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import { z } from 'zod';

import { publicArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import { assertArchiveExpiryAuthority } from '@/governance/archiveExpiryChecks';
import { completeAudit } from '@/governance/audit';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import StoragePolicy from '@/models/storagePolicy';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const identity = z
  .object({
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    jobId: z.string().uuid(),
    workerId: z.string().uuid(),
  })
  .strict();
const transitions = getCounter('hyperdx.governance.archive_expiry_receipts', {
  description: 'Original archive expiry journal and completion transitions.',
});
const leaseIdentity = identity.extend({ leaseToken: z.string().uuid() });

export async function claimArchiveExpiryJob(
  teamId: string,
  jobId: string,
  workerId: string,
) {
  identity.parse({ teamId, jobId, workerId });
  const now = new Date();
  const job = await ArchiveExpiryJob.findOneAndUpdate(
    {
      teamId,
      jobId,
      status: { $in: ['queued', 'running'] },
      $or: [{ workerId: { $exists: false } }, { workerUntil: { $lte: now } }],
    },
    {
      $set: {
        workerId,
        leaseToken: randomUUID(),
        workerUntil: new Date(now.getTime() + 60000),
        status: 'running',
      },
      $inc: { version: 1 },
    },
    { new: true, writeConcern: { w: 'majority' } },
  ).select('+authority +workerId +workerUntil +leaseToken');
  if (job == null) return null;
  setBusinessContext({ teamId, userId: job.actorId });
  return Object.assign(job, {
    leaseToken: z.string().uuid().parse(job.leaseToken),
  });
}

async function transitionStep(
  teamId: string,
  jobId: string,
  workerId: string,
  index: number,
  state: 'submitted' | 'complete',
  leaseToken: string,
) {
  leaseIdentity.parse({ teamId, jobId, workerId, leaseToken });
  z.number().int().min(0).max(31).parse(index);
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const now = new Date();
        const job = await ArchiveExpiryJob.findOne({
          teamId,
          jobId,
          workerId,
          leaseToken,
          workerUntil: { $gt: now },
          status: 'running',
        })
          .select('+authority +workerId +workerUntil')
          .session(session)
          .orFail();
        setBusinessContext({ teamId, userId: job.actorId });
        await assertArchiveExpiryAuthority(job, session);
        if (
          index >= job.steps.length ||
          job.steps.slice(0, index).some(step => step.state !== 'complete') ||
          (state === 'complete' &&
            job.steps.at(index)?.state !== 'submitted') ||
          job.steps.at(index)?.state === 'complete'
        )
          throw new Error('Archive expiry journal transition is unavailable');
        const changed = await ArchiveExpiryJob.updateOne(
          {
            teamId,
            jobId,
            workerId,
            leaseToken,
            version: job.version,
            workerUntil: { $gt: now },
          },
          {
            $set: {
              [`steps.${index}.state`]: state,
              workerUntil: new Date(now.getTime() + 60000),
            },
            $inc: { version: 1 },
          },
          { session },
        );
        if (changed.modifiedCount !== 1)
          throw new Error('Archive expiry worker lease changed');
      },
      { writeConcern: { w: 'majority' } },
    );
    transitions.add(1, { transition: state, outcome: 'stored' });
  } catch (error) {
    transitions.add(1, { transition: state, outcome: 'refused' });
    throw error;
  } finally {
    await session.endSession();
  }
}

export function journalArchiveExpiryStep(
  teamId: string,
  jobId: string,
  workerId: string,
  index: number,
  leaseToken: string,
) {
  return transitionStep(
    teamId,
    jobId,
    workerId,
    index,
    'submitted',
    leaseToken,
  );
}
export function recordArchiveExpiryStep(
  teamId: string,
  jobId: string,
  workerId: string,
  index: number,
  leaseToken: string,
) {
  return transitionStep(teamId, jobId, workerId, index, 'complete', leaseToken);
}

export async function completeArchiveExpiryJob(
  teamId: string,
  jobId: string,
  workerId: string,
  leaseToken: string,
) {
  leaseIdentity.parse({ teamId, jobId, workerId, leaseToken });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const now = new Date();
        const job = await ArchiveExpiryJob.findOne({
          teamId,
          jobId,
          workerId,
          leaseToken,
          workerUntil: { $gt: now },
          status: 'running',
        })
          .select('+authority +workerId +workerUntil')
          .session(session)
          .orFail();
        setBusinessContext({ teamId, userId: job.actorId });
        await assertArchiveExpiryAuthority(job, session);
        if (job.steps.some(step => step.state !== 'complete'))
          throw new Error('Archive expiry receipts are incomplete');
        const changed = await ArchiveExpiryJob.updateOne(
          {
            teamId,
            jobId,
            workerId,
            leaseToken,
            version: job.version,
            workerUntil: { $gt: now },
            status: 'running',
          },
          {
            $set: { status: 'complete', completedAt: now },
            $inc: { version: 1 },
            $unset: { workerId: 1, workerUntil: 1, leaseToken: 1 },
          },
          { session },
        );
        if (changed.modifiedCount !== 1)
          throw new Error('Archive expiry worker lease changed');
        const released = await StoragePolicy.updateOne(
          {
            teamId,
            version: job.policyVersion,
            'mutation.id': jobId,
            'mutation.action': 'expire',
            'mutation.signal': 'all',
            'holds.0': { $exists: false },
          },
          { $unset: { mutation: 1 }, $inc: { version: 1 } },
          { session },
        );
        if (released.modifiedCount !== 1)
          throw new Error('Archive expiry policy fence changed');
        await completeAudit(teamId, job.correlationId, 200, session);
      },
      { writeConcern: { w: 'majority' } },
    );
    transitions.add(1, { transition: 'complete', outcome: 'stored' });
    return publicArchiveExpiryJob(
      await ArchiveExpiryJob.findOne({ teamId, jobId }).orFail(),
    );
  } catch (error) {
    transitions.add(1, { transition: 'complete', outcome: 'refused' });
    throw error;
  } finally {
    await session.endSession();
  }
}
