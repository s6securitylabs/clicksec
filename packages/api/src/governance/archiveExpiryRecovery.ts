import mongoose from 'mongoose';
import { z } from 'zod';

import { publicArchiveExpiryJob } from '@/governance/archiveExpiryAdmission';
import { assertArchiveExpiryAuthority } from '@/governance/archiveExpiryChecks';
import { auditReason, beginAudit, completeAudit } from '@/governance/audit';
import ArchiveExpiryJob from '@/models/archiveExpiryJob';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const identity = z
  .object({
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    jobId: z.string().uuid(),
    workerId: z.string().uuid(),
    leaseToken: z.string().uuid(),
  })
  .strict();
const transitions = getCounter('hyperdx.governance.archive_expiry_recovery', {
  description: 'Original-version expiry recovery transitions.',
});

/** Uncertainty keeps both the durable audit intent and policy fence. */
export async function markArchiveExpiryUnresolved(
  teamId: string,
  jobId: string,
  workerId: string,
  leaseToken: string,
) {
  identity.parse({ teamId, jobId, workerId, leaseToken });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const job = await ArchiveExpiryJob.findOne({
          teamId,
          jobId,
          workerId,
          leaseToken,
          status: 'running',
          workerUntil: { $gt: new Date() },
        })
          .select('+authority +workerId +workerUntil')
          .session(session)
          .orFail();
        setBusinessContext({ teamId, userId: job.actorId });
        await assertArchiveExpiryAuthority(job, session);
        const changed = await ArchiveExpiryJob.updateOne(
          {
            teamId,
            jobId,
            workerId,
            leaseToken,
            version: job.version,
            status: 'running',
          },
          {
            $set: { status: 'reconciliation-required' },
            $unset: { workerId: 1, workerUntil: 1, leaseToken: 1 },
            $inc: { version: 1 },
          },
          { session },
        );
        if (changed.modifiedCount !== 1)
          throw new Error('Archive expiry lease changed');
      },
      { writeConcern: { w: 'majority' } },
    );
    transitions.add(1, { transition: 'reconciliation-required' });
  } finally {
    await session.endSession();
  }
}

const consent = z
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

/** Server-only recovery after re-observing the fixed bucket controls. Original
 * pins and the policy fence persist; this never claims physical completion.
 */
export async function requeueArchiveExpiryJob(
  rawActor: unknown,
  jobId: string,
) {
  const actor = consent.parse(rawActor);
  z.string().uuid().parse(jobId);
  setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
  const job = await ArchiveExpiryJob.findOne({
    teamId: actor.teamId,
    jobId,
    version: actor.expectedVersion,
    status: 'reconciliation-required',
    workerId: { $exists: false },
  })
    .read('primary')
    .readConcern('majority')
    .orFail();
  const auditId = await beginAudit({
    ...actor,
    parentCorrelationId: job.correlationId,
    permission: 'governance:manage',
    operation: 'storage.archive.reconcile',
    resource: {
      type: 'archive_expiry_job',
      id: jobId,
      fromVersion: job.version,
      toVersion: job.version + 1,
    },
  });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const current = await ArchiveExpiryJob.findOne({
          teamId: actor.teamId,
          jobId,
          version: actor.expectedVersion,
          status: 'reconciliation-required',
          workerId: { $exists: false },
        })
          .select('+authority')
          .session(session)
          .orFail();
        await assertArchiveExpiryAuthority(current, session);
        const changed = await ArchiveExpiryJob.updateOne(
          {
            teamId: actor.teamId,
            jobId,
            version: current.version,
            status: 'reconciliation-required',
            workerId: { $exists: false },
          },
          {
            $set: { status: 'queued' },
            $inc: { version: 1 },
            $unset: { workerUntil: 1, leaseToken: 1 },
          },
          { session },
        );
        if (changed.modifiedCount !== 1)
          throw new Error('Original expiry recovery is stale');
        await completeAudit(actor.teamId, auditId, 200, session);
      },
      { writeConcern: { w: 'majority' } },
    );
    transitions.add(1, { transition: 'queued' });
    return publicArchiveExpiryJob(
      await ArchiveExpiryJob.findOne({
        teamId: actor.teamId,
        jobId,
      })
        .read('primary')
        .readConcern('majority')
        .orFail(),
    );
  } finally {
    await session.endSession();
  }
}
