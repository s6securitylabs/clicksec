import { AlertErrorType } from '@hyperdx/common-utils/dist/types';
import type mongoose from 'mongoose';

import Alert, { type IAlertError } from '@/models/alert';
import DetectionExecution, {
  type IDetectionExecution,
} from '@/models/detectionExecution';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';
// Not via executionOwnership, which imports this module.
import {
  executionTransaction,
  fenceDetectionExecution,
} from '@/tasks/checkAlerts/executionTransactions';

export async function holdChangedExecution(claim: DetectionExecutionClaim) {
  return executionTransaction(async session => {
    if (!(await fenceDetectionExecution(claim, session))) return false;
    const result = await DetectionExecution.updateOne(
      {
        _id: claim.executionId,
        team: claim.teamId,
        alert: claim.alertId,
        token: claim.token,
      },
      { $set: { status: 'needs_reconciliation' }, $inc: { version: 1 } },
      { session },
    );
    return result.matchedCount === 1;
  });
}

export const EXECUTION_HOLD_PREFIX = 'Evaluation is paused';
const RESUME =
  "Open the detection's Findings and delivery tab, check the destination, then record a decision to resume evaluation.";
const REVIEW =
  "Open the detection's Findings and delivery tab, review that window, then record a decision to resume evaluation.";

type HeldRun = Pick<IDetectionExecution, 'windowStart' | 'notifications'>;

/** The error a held detection shows until an operator records a decision. */
export function executionHoldError(run: HeldRun): IAlertError {
  const window = run.windowStart.toISOString();
  const uncertain = run.notifications.some(n => n.status === 'uncertain');
  return {
    timestamp: new Date(),
    type: uncertain ? AlertErrorType.WEBHOOK_ERROR : AlertErrorType.UNKNOWN,
    message: uncertain
      ? `${EXECUTION_HOLD_PREFIX}: a notification for the window starting ${window} may already have been sent, and it is never sent twice. ${RESUME}`
      : `${EXECUTION_HOLD_PREFIX}: the window starting ${window} stopped before its results were committed or all its notifications were attempted, for example after a restart, an edit to the detection's query, or a delivery that may have arrived. ${REVIEW}`,
  };
}

/**
 * Show why evaluation is withheld. Writes only when the message changes, so a
 * held detection costs one update rather than one per scheduler tick.
 */
export async function showExecutionHold(
  alert: {
    _id: unknown;
    team: unknown;
    executionErrors?: IAlertError[] | null;
  },
  run: HeldRun,
  session: mongoose.ClientSession,
) {
  const hold = executionHoldError(run);
  const current = (alert.executionErrors ?? []).map(
    ({ timestamp, type, message }) => ({ timestamp, type, message }),
  );
  if (current.some(error => error.message === hold.message)) return;
  await Alert.updateOne(
    { _id: alert._id, team: alert.team },
    {
      $set: {
        executionErrors: [
          ...current.filter(
            error => !error.message.startsWith(EXECUTION_HOLD_PREFIX),
          ),
          hold,
        ],
      },
    },
    { session },
  );
}

/** Remove the hold message once an operator has decided. */
export async function clearExecutionHold(
  run: Pick<IDetectionExecution, 'alert' | 'team'>,
  session: mongoose.ClientSession,
) {
  await Alert.updateOne(
    { _id: run.alert, team: run.team },
    {
      $pull: {
        executionErrors: {
          message: { $regex: `^${EXECUTION_HOLD_PREFIX}` },
        },
      },
    },
    { session },
  );
}
