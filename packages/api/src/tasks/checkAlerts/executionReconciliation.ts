import mongoose from 'mongoose';
import { z } from 'zod';

import Alert from '@/models/alert';
import DetectionExecution from '@/models/detectionExecution';
import { commitExecutionHistories } from '@/tasks/checkAlerts/executionHistoryCommit';
import {
  clearExecutionHold,
  EXECUTION_HOLD_PREFIX,
  showExecutionHold,
} from '@/tasks/checkAlerts/executionHold';
import { expiryUnlessLinked } from '@/tasks/checkAlerts/executionRetention';
import { executionTransaction } from '@/tasks/checkAlerts/executionTransactions';
import { setBusinessContext, withSpan } from '@/utils/instrumentation';
const objectId = z.string().refine(mongoose.Types.ObjectId.isValid);
export async function reconcileDetectionExecution(input: {
  teamId: string;
  alertId: string;
  executionId: string;
  expectedVersion: number;
  action: 'confirm_delivered' | 'confirm_not_delivered';
  actorId: string;
  reason: string;
}) {
  z.object({
    teamId: objectId,
    alertId: objectId,
    executionId: z.string().max(128),
    expectedVersion: z.number().int().positive(),
    action: z.enum(['confirm_delivered', 'confirm_not_delivered']),
    actorId: objectId,
    reason: z.string().trim().min(1).max(2048),
  })
    .strict()
    .parse(input);
  return withSpan('detections.reconcile_execution', async () => {
    setBusinessContext({
      teamId: input.teamId,
      userId: input.actorId,
      'hyperdx.detections.alert_id': input.alertId,
    });
    return executionTransaction(async session => {
      const run = await DetectionExecution.findOne({
        _id: input.executionId,
        team: input.teamId,
        alert: input.alertId,
      }).session(session);
      if (!run) return null;
      if (run.version !== input.expectedVersion)
        throw new Error('Detection execution version conflict');
      if (run.status !== 'needs_reconciliation')
        throw new Error('Detection execution does not require reconciliation');
      run.notifications.forEach(notification => {
        if (notification.status === 'uncertain')
          notification.status =
            input.action === 'confirm_delivered' ? 'acknowledged' : 'abandoned';
      });
      if (run.histories?.length) {
        // Committing replaces the detection's errors. Keep what is already
        // shown, apart from the pause message, which is decided below.
        const current = await Alert.findOne({ _id: run.alert, team: run.team })
          .select('executionErrors')
          .session(session);
        const kept = (current?.executionErrors ?? [])
          .map(({ timestamp, type, message }) => ({ timestamp, type, message }))
          .filter(error => !error.message.startsWith(EXECUTION_HOLD_PREFIX));
        await commitExecutionHistories(run, run.histories, kept, session);
      }
      run.status = 'reconciled';
      run.expiresAt = await expiryUnlessLinked(run, session);
      run.decisions.push({
        action: input.action,
        actorId: input.actorId,
        reason: input.reason,
        at: new Date(),
      });
      run.version++;
      await run.save({ session });
      // If another window is still held, name that one; otherwise evaluation
      // resumes, so remove the pause message and keep any other error.
      const stillHeld = await DetectionExecution.findOne({
        team: run.team,
        alert: run.alert,
        status: 'needs_reconciliation',
      })
        .sort({ windowStart: 1 })
        .select('windowStart notifications')
        .session(session);
      const alert = stillHeld
        ? await Alert.findOne({ _id: run.alert, team: run.team })
            .select('team executionErrors')
            .session(session)
        : null;
      if (stillHeld && alert)
        await showExecutionHold(alert, stillHeld, session);
      else await clearExecutionHold(run, session);
      return run;
    });
  });
}
