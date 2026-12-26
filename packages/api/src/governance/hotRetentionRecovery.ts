import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import { z } from 'zod';

import { auditReason, beginAudit, completeAudit } from '@/governance/audit';
import { publicHotRetentionJob } from '@/governance/hotRetentionAdmission';
import { assertHotRetentionAuthority } from '@/governance/hotRetentionAuthority';
import { HotRetentionReceiptSchema } from '@/governance/hotRetentionReceipts';
import HotRetentionJob from '@/models/hotRetentionJob';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { BaseError, StatusCode } from '@/utils/errors';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const transitions = getCounter(
  'hyperdx.governance.hot_retention_reconciliations',
  { description: 'Reasoned retention recovery outcomes.' },
);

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

/** A reasoned operator request may resume only after the server observes a
 * completed or expired-and-drained physical attempt. Retain that old receipt
 * before assigning a fresh attempt; an unknown response never authorizes retry.
 */
export async function requeueObservedHotRetentionJob(
  rawActor: unknown,
  jobId: string,
  rawReceipt: unknown,
) {
  const actor = actorSchema.parse(rawActor);
  z.string().uuid().parse(jobId);
  const parsed = HotRetentionReceiptSchema.safeParse(rawReceipt);
  if (rawReceipt !== undefined && !parsed.success)
    throw new BaseError(
      'Retention attempt is unresolved',
      StatusCode.CONFLICT,
      true,
      'Deletion is still uncertain; retry reconciliation after the request window expires',
    );
  const receipt = parsed.success ? parsed.data : undefined;
  setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
  const job = await HotRetentionJob.findOne({
    teamId: actor.teamId,
    jobId,
    version: actor.expectedVersion,
    status: 'reconciliation-required',
  }).orFail();
  const correlationId = await beginAudit({
    ...actor,
    parentCorrelationId: job.correlationId,
    permission: 'governance:manage',
    operation: 'storage.retention.reconcile',
    resource: {
      type: 'hot_retention_job',
      id: jobId,
      fromVersion: job.version,
      toVersion: job.version + 1,
    },
  });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const current = await HotRetentionJob.findOne({
          teamId: actor.teamId,
          jobId,
          version: actor.expectedVersion,
          status: 'reconciliation-required',
        })
          .session(session)
          .orFail();
        await assertHotRetentionAuthority(current, session);
        setBusinessContext({ teamId: actor.teamId, userId: actor.actorId });
        const step = current.steps.find(value => value.state !== 'complete');
        if (!step || step.state === 'planned') {
          if (
            current.steps.length !== managedHotTables.length ||
            rawReceipt !== undefined
          )
            throw new Error(
              'Retention finalization lacks all physical receipts',
            );
          const result = await HotRetentionJob.updateOne(
            { teamId: actor.teamId, jobId, version: current.version },
            {
              $set: { status: 'queued' },
              $unset: { workerId: 1, workerUntil: 1 },
              $inc: { version: 1 },
            },
            { session },
          );
          if (result.modifiedCount !== 1)
            throw new Error('Retention finalization ownership changed');
          await completeAudit(actor.teamId, correlationId, 200, session);
          return;
        }
        if (
          !receipt ||
          step.state !== 'submitted' ||
          !step.validUntilNanos ||
          (step.previousAttempts?.length ?? 0) >= 16
        )
          throw new Error(
            'Retention reconciliation lacks a bounded submitted attempt',
          );
        const done = receipt.expiredRows === '0';
        const previousAttempts = [
          ...(step.previousAttempts ?? []),
          {
            attemptId: step.attemptId,
            validUntilNanos: step.validUntilNanos,
            drainedAt: new Date(),
            expiredRows: receipt.expiredRows,
            ...(receipt.mutationId ? { mutationId: receipt.mutationId } : {}),
          },
        ];
        const result = await HotRetentionJob.updateOne(
          {
            teamId: actor.teamId,
            jobId,
            version: current.version,
            steps: {
              $elemMatch: { attemptId: step.attemptId, state: 'submitted' },
            },
          },
          {
            $set: {
              status: 'queued',
              'steps.$.state': done ? 'complete' : 'planned',
              'steps.$.attemptId': done ? step.attemptId : randomUUID(),
              'steps.$.previousAttempts': previousAttempts,
              ...(done
                ? {
                    'steps.$.completedAt': new Date(),
                    ...(receipt.mutationId
                      ? { 'steps.$.mutationId': receipt.mutationId }
                      : {}),
                  }
                : {}),
            },
            $unset: {
              workerId: 1,
              workerUntil: 1,
              ...(!done
                ? {
                    'steps.$.validUntilNanos': 1,
                    'steps.$.submittedAt': 1,
                    'steps.$.mutationId': 1,
                  }
                : {}),
            },
            $inc: { version: 1 },
          },
          { session },
        );
        if (result.modifiedCount !== 1)
          throw new Error('Retention reconciliation ownership changed');
        await completeAudit(actor.teamId, correlationId, 200, session);
      },
      { writeConcern: { w: 'majority' } },
    );
    transitions.add(1, { state: 'reconciled' });
    return publicHotRetentionJob(
      await HotRetentionJob.findOne({ teamId: actor.teamId, jobId }).orFail(),
    );
  } finally {
    await session.endSession();
  }
}
