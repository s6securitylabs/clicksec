import Alert, { type IAlertError } from '@/models/alert';
import type { IAlertHistory } from '@/models/alertHistory';
import DetectionExecution, {
  executionExpiry,
} from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import { toTeamId } from '@/storage/core';
import { commitExecutionHistories } from '@/tasks/checkAlerts/executionHistoryCommit';
import { closeInterruptedExecution } from '@/tasks/checkAlerts/executionInterruption';
import {
  type DetectionExecutionClaim,
  executionTransaction,
  fenceDetectionExecution,
} from '@/tasks/checkAlerts/executionOwnership';
import { expiryUnlessLinked } from '@/tasks/checkAlerts/executionRetention';
import { cutErrorText } from '@/tasks/checkAlerts/findingLimits';
import { savePlan } from '@/tasks/checkAlerts/notificationPlan';
import { isChecked } from '@/tasks/checkAlerts/uncheckedProblems';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const notifications = getCounter('hyperdx.detections.notification_receipts', {
  description: 'Detection notification receipt acknowledgements.',
});
const MAX_ERRORS = 50;
const scope = (claim: DetectionExecutionClaim) => ({
  _id: claim.executionId,
  team: claim.teamId,
  alert: claim.alertId,
  token: claim.token,
});
/**
 * Save the result of a check and its messages, all or nothing. A check that
 * stops before this has saved and announced nothing, so the next one covers
 * its time again. Once this has succeeded, the sender has the messages.
 */
export async function persistDetectionHistories(
  claim: DetectionExecutionClaim,
  histories: IAlertHistory[],
  errors: IAlertError[],
) {
  const { plan } = claim;
  if (!plan) throw new Error('The check has no plan for its messages');
  const cutErrors = cutErrorText(errors.slice(0, MAX_ERRORS));
  return executionTransaction(async session => {
    if (!(await fenceDetectionExecution(claim, session)))
      throw new Error('Detection execution ownership expired');
    const run = await DetectionExecution.findOne(scope(claim)).session(session);
    if (!run) throw new Error('Detection execution ownership unavailable');
    const alert = await Alert.findOne({
      _id: claim.alertId,
      team: claim.teamId,
    })
      .select('enabled state tombstonedAt silenced')
      .session(session)
      .lean();
    // Turned off or deleted while the check ran: keep the result and leave the
    // problems alone. endUncheckedProblems ends them and says so. An alert that
    // was only edited still announces what it found as it was, because nobody
    // looks at this time again.
    const checked = isChecked(alert);
    const quiet = (alert?.silenced?.until?.getTime() ?? 0) > Date.now();
    if (checked)
      await savePlan(
        toTeamId(claim.teamId),
        claim.alertId,
        plan,
        quiet,
        session,
      );
    await commitExecutionHistories(run, plan.findings, cutErrors, session, {
      all: histories,
      gapNotice: checked && !quiet ? plan.gapNotice : undefined,
      fired: group =>
        plan.announced.has(group)
          ? undefined
          : checked && !quiet && plan.fired.has(group),
    });
    // The findings are stored above, so the run needs no copy of them.
    run.evaluationErrors = cutErrors;
    run.shortened = plan.shortened ?? undefined;
    run.finishedAt = new Date();
    run.status = 'completed';
    // Findings first become visible here, so only a retry of a failed attempt
    // can already be linked to a case. Skip the lookup for every other run.
    run.expiresAt = run.failureCount
      ? await expiryUnlessLinked(run, session)
      : executionExpiry();
    run.version++;
    await run.save({ session });
    return true;
  });
}
/**
 * Hold the claim for the full time again. Writing the messages can take a
 * while, and a claim that ends meanwhile would cost the result as well.
 */
export async function renewDetectionExecution(claim: DetectionExecutionClaim) {
  const held = await executionTransaction(
    async session => (await fenceDetectionExecution(claim, session)) != null,
  );
  if (!held) throw new Error('Detection execution ownership expired');
}
export async function releaseDetectionExecution(
  claim: DetectionExecutionClaim,
) {
  setBusinessContext({
    teamId: claim.teamId,
    'hyperdx.detections.alert_id': claim.alertId,
  });
  return executionTransaction(async session => {
    if (!(await fenceDetectionExecution(claim, session))) return false;
    const run = await DetectionExecution.findOne(scope(claim)).session(session);
    // Every way of ending an evaluation passes here, including one that could
    // not record its own failure.
    if (
      run &&
      !(await closeInterruptedExecution(run, session)) &&
      (run.notifications.some(n => n.status === 'uncertain') ||
        ['evaluating', 'persisting'].includes(run.status))
    ) {
      run.status = 'needs_reconciliation';
      run.version++;
      await run.save({ session });
      notifications.add(1, { outcome: 'uncertain' });
    }
    await DetectionExecutionLease.deleteOne(
      { _id: claim.leaseId, token: claim.token },
      { session },
    );
    return true;
  });
}
