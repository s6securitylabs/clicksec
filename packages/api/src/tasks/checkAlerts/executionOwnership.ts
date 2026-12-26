import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { z } from 'zod';

import Alert, { AlertState } from '@/models/alert';
import DetectionExecution, {
  type DetectionExecutionSnapshot,
} from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import {
  DetectionHistorySnapshotSchema,
  isDetectionTombstone,
} from '@/models/versionHistory';
import { showExecutionHold } from '@/tasks/checkAlerts/executionHold';
import { closeInterruptedExecution } from '@/tasks/checkAlerts/executionInterruption';
import { recoverUnsentExecution } from '@/tasks/checkAlerts/executionRecovery';
import {
  keepRuleSnapshot,
  loadExecutionSnapshot,
} from '@/tasks/checkAlerts/executionSnapshots';
import {
  DETECTION_LEASE_MS,
  executionTransaction,
} from '@/tasks/checkAlerts/executionTransactions';
import type { NotificationPlan } from '@/tasks/checkAlerts/notificationPlan';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';
export { reconcileDetectionExecution } from '@/tasks/checkAlerts/executionReconciliation';
export {
  executionTransaction,
  fenceDetectionExecution,
} from '@/tasks/checkAlerts/executionTransactions';

const leases = getCounter('hyperdx.detections.execution_ownership', {
  description: 'Durable detection ownership decisions.',
});
const objectId = z.string().refine(mongoose.Types.ObjectId.isValid);
const inputSchema = z
  .object({
    teamId: objectId,
    alertId: objectId,
    ruleVersion: z.number().int().positive(),
    windowStart: z.date(),
    dateRange: z.tuple([z.date(), z.date()]),
    missed: z.array(z.object({ from: z.date(), to: z.date() })).optional(),
    gap: z
      .object({
        id: z.string(),
        to: z.date(),
        turn: z.number().int(),
        summary: z.boolean().optional(),
        late: z.boolean().optional(),
      })
      .optional(),
    snapshot: z
      .object({
        rule: DetectionHistorySnapshotSchema.refine(
          rule => !isDetectionTombstone(rule),
        ),
        query: z
          .object({
            where: z.string().max(65536),
            whereLanguage: z.enum(['sql', 'lucene']),
            filters: z.array(z.unknown()).max(64),
            tileConfig: z.unknown().optional(),
            configuration: z.unknown().optional(),
          })
          .strict(),
        source: z
          .object({
            sourceId: objectId,
            connectionId: objectId,
            databaseName: z.string().max(256),
            tableName: z.string().max(256),
            kind: z.string().max(32),
            configuration: z.unknown().optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
  })
  .strict();
export type DetectionExecutionClaim = {
  executionId: string;
  leaseId: string;
  teamId: string;
  alertId: string;
  token: string;
  ruleVersion: number;
  snapshot: DetectionExecutionSnapshot;
  /** The messages and problems to save with the result. Only in memory. */
  plan?: NotificationPlan;
};
type ClaimInput = {
  teamId: string;
  alertId: string;
  ruleVersion: number;
  windowStart: Date;
  dateRange: [Date, Date];
  snapshot: DetectionExecutionSnapshot;
} & ClaimOptions;
/** How a check relates to the time in which no check ran. */
export type ClaimOptions = {
  /** Periods that this check found and leaves to later pieces. */
  missed?: { from: Date; to: Date }[];
  /** The missed period that this check works on, and up to where. */
  gap?: {
    id: string;
    to: Date;
    turn: number;
    summary?: boolean;
    /** It is about late logs, see ILateLogs. */
    late?: boolean;
  };
};

export async function claimDetectionExecution(
  input: ClaimInput,
): Promise<DetectionExecutionClaim | null> {
  inputSchema.parse(input);
  if (
    Buffer.byteLength(JSON.stringify(input.snapshot)) > 1024 * 1024 ||
    input.dateRange[1] <= input.dateRange[0]
  )
    throw new Error('Detection execution snapshot or window limit exceeded');
  return withSpan('detections.claim_execution', async () => {
    setBusinessContext({
      teamId: input.teamId,
      'hyperdx.detections.alert_id': input.alertId,
    });
    const leaseId = `${input.teamId}:${input.alertId}`;
    // Each try of a piece of a gap is a record of its own, so one that was
    // interrupted cannot block the gap. The gap moves on in the transaction
    // that saves the findings, so no piece is saved twice.
    const executionId = `${leaseId}:${input.windowStart.toISOString()}${
      input.gap ? `:${input.gap.late ? 'late' : 'gap'}${input.gap.turn}` : ''
    }`;
    const token = randomUUID();
    let outcome = 'withheld';
    try {
      const claim = await executionTransaction(async session => {
        // The driver may rerun this callback after a transient conflict.
        outcome = 'withheld';
        const alert = await Alert.findOne({
          _id: input.alertId,
          team: input.teamId,
          enabled: { $ne: false },
          state: { $ne: AlertState.DISABLED },
          tombstonedAt: { $exists: false },
        }).session(session);
        if (!alert || (alert.version ?? 1) !== input.ruleVersion) return null;
        // A window that may have sent something withholds every later window.
        // Say so on the detection, or it silently stops evaluating. A window
        // that sent nothing needs no decision, so close it and continue.
        const heldRuns = await DetectionExecution.find({
          team: input.teamId,
          alert: input.alertId,
          status: 'needs_reconciliation',
        })
          .sort({ windowStart: 1 })
          .session(session);
        for (const held of heldRuns) {
          if (await recoverUnsentExecution(alert, held, session)) continue;
          await showExecutionHold(alert, held, session);
          outcome = 'reconciliation_hold';
          return null;
        }
        const now = new Date();
        const priorLease =
          await DetectionExecutionLease.findById(leaseId).session(session);
        if (priorLease && priorLease.until <= now) {
          const abandoned = await DetectionExecution.findById(
            priorLease.executionId,
          ).session(session);
          // Its worker has gone. Without a result or a receipt there is
          // nothing to review, so close it and carry on. If this is the same
          // window, it is evaluated again below.
          if (
            abandoned &&
            !(await closeInterruptedExecution(abandoned, session)) &&
            (['evaluating', 'persisting'].includes(abandoned.status) ||
              abandoned.notifications.some(n => n.status === 'uncertain')) &&
            !(await recoverUnsentExecution(alert, abandoned, session))
          ) {
            abandoned.status = 'needs_reconciliation';
            abandoned.version++;
            await abandoned.save({ session });
            await DetectionExecutionLease.deleteOne(
              { _id: leaseId, token: priorLease.token },
              { session },
            );
            await showExecutionHold(alert, abandoned, session);
            outcome = 'reconciliation_hold';
            return null;
          }
        }
        const lease = await DetectionExecutionLease.findOneAndUpdate(
          {
            _id: leaseId,
            $or: [{ until: { $lte: now } }, { token: { $exists: false } }],
          },
          {
            $set: {
              team: input.teamId,
              alert: input.alertId,
              executionId,
              token,
              until: new Date(now.getTime() + DETECTION_LEASE_MS),
            },
          },
          { new: true, upsert: true, session },
        );
        if (!lease) return null;
        const previous =
          await DetectionExecution.findById(executionId).session(session);
        if (
          previous &&
          ([
            'completed',
            'reconciled',
            'needs_reconciliation',
            'persisting',
          ].includes(previous.status) ||
            previous.notifications.some(n => n.status === 'uncertain'))
        ) {
          if (
            previous.notifications.some(n => n.status === 'uncertain') &&
            previous.status !== 'needs_reconciliation'
          ) {
            previous.status = 'needs_reconciliation';
            previous.version++;
            await previous.save({ session });
            await showExecutionHold(alert, previous, session);
            outcome = 'reconciliation_hold';
          }
          await DetectionExecutionLease.deleteOne(
            { _id: leaseId, token },
            { session },
          );
          return null;
        }
        // A retry keeps the snapshot of its first attempt, even if the rule's
        // saved search or Source has been edited since. The caller compares it
        // with what it is about to evaluate.
        const snapshot = previous
          ? await loadExecutionSnapshot(previous, session)
          : input.snapshot;
        if (!snapshot)
          throw new Error('Detection execution rule snapshot unavailable');
        const run =
          previous ??
          new DetectionExecution({
            _id: executionId,
            team: input.teamId,
            alert: input.alertId,
            ruleVersion: input.ruleVersion,
            windowStart: input.windowStart,
            dateRange: input.dateRange,
            snapshotId: await keepRuleSnapshot(
              {
                team: input.teamId,
                alert: input.alertId,
                ruleVersion: input.ruleVersion,
                snapshot,
              },
              session,
            ),
            status: 'evaluating',
            token,
            version: 1,
          });
        // A definite query-only failure can retry the same scheduled window.
        // Keep cumulative failure evidence; completed/possibly sent work above
        // is never replayed. The immutable snapshot is still checked by caller.
        if (run.status === 'failed') {
          if (run.notifications.length > 0 || run.histories?.length) {
            throw new Error(
              'Failed detection contains delivery or finding metadata',
            );
          }
          run.status = 'evaluating';
          run.finishedAt = undefined;
          run.expiresAt = undefined;
          run.version++;
        }
        run.token = token;
        // A retry of a failed window can know of more missed time.
        run.missed = input.missed?.length ? input.missed : undefined;
        run.gap = input.gap && {
          id: input.gap.id,
          to: input.gap.to,
          summary: input.gap.summary,
        };
        await run.save({ session });
        return {
          executionId,
          leaseId,
          teamId: input.teamId,
          alertId: input.alertId,
          token,
          ruleVersion: run.ruleVersion,
          snapshot,
        };
      });
      leases.add(1, { outcome: claim ? 'claimed' : outcome });
      return claim;
    } catch (error) {
      if (
        error instanceof mongoose.mongo.MongoServerError &&
        error.code === 11000
      ) {
        leases.add(1, { outcome: 'held' });
        return null;
      }
      leases.add(1, { outcome: 'unavailable' });
      throw error;
    }
  });
}
