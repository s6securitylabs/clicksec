import Alert, { AlertState, type IAlertError } from '@/models/alert';
import AlertHistory, {
  type IAlertHistoryAnalytics,
} from '@/models/alertHistory';
import DetectionExecution, {
  executionExpiry,
} from '@/models/detectionExecution';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';
import { expiryUnlessLinked } from '@/tasks/checkAlerts/executionRetention';
import {
  executionScope,
  executionTransaction,
  fenceDetectionExecution,
} from '@/tasks/checkAlerts/executionTransactions';

/** Failure evidence and its terminal outcome must commit together. Never turn
 * staged findings or a possibly delivered notification into a query failure. */
export async function recordDetectionFailure(
  claim: DetectionExecutionClaim,
  errors: IAlertError[],
  evaluationWindowStart?: Date,
  analytics?: IAlertHistoryAnalytics,
) {
  return executionTransaction(async session => {
    if (!(await fenceDetectionExecution(claim, session)))
      throw new Error('Detection failure ownership expired');
    const run = await DetectionExecution.findOne(executionScope(claim)).session(
      session,
    );
    if (!run) throw new Error('Detection failure ownership unavailable');
    // A late error callback must not overwrite an acknowledged outcome.
    if (['completed', 'failed', 'reconciled'].includes(run.status)) return true;
    run.evaluationErrors = errors;
    run.status =
      run.status === 'evaluating' && run.notifications.length === 0
        ? 'failed'
        : 'needs_reconciliation';
    run.finishedAt = new Date();
    if (run.status === 'failed') {
      // Only an earlier attempt can already have a finding linked to a case.
      run.expiresAt = run.failureCount
        ? await expiryUnlessLinked(run, session)
        : executionExpiry();
      run.failureCount = (run.failureCount ?? 0) + 1;
      run.lastFailure = { at: run.finishedAt, errors };
    }
    run.version++;
    await run.save({ session });
    // A failed piece of a missed period says nothing about the present checks.
    // The gap itself counts its failures.
    if (run.gap) return true;
    const version =
      claim.ruleVersion === 1
        ? { $or: [{ version: 1 }, { version: { $exists: false } }] }
        : { version: claim.ruleVersion };
    await Alert.updateOne(
      { _id: claim.alertId, team: claim.teamId, ...version },
      { $set: { executionErrors: errors } },
      { session },
    );
    if (evaluationWindowStart)
      await AlertHistory.updateOne(
        {
          alert: claim.alertId,
          team: claim.teamId,
          createdAt: evaluationWindowStart,
          state: AlertState.ERROR,
        },
        {
          $set: {
            errors,
            analytics,
            executionId: claim.executionId,
            ruleVersion: claim.ruleVersion,
          },
          $setOnInsert: { counts: 0, lastValues: [] },
        },
        { upsert: true, session },
      );
    return true;
  });
}
