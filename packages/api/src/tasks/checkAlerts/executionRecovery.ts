import type mongoose from 'mongoose';

import type { IAlert } from '@/models/alert';
import type { IDetectionExecution } from '@/models/detectionExecution';
import { commitExecutionHistories } from '@/tasks/checkAlerts/executionHistoryCommit';
import {
  clearExecutionHold,
  EXECUTION_HOLD_PREFIX,
} from '@/tasks/checkAlerts/executionHold';
import { expiryUnlessLinked } from '@/tasks/checkAlerts/executionRetention';
import { loadExecutionSnapshot } from '@/tasks/checkAlerts/executionSnapshots';

/**
 * Close an interrupted window that provably sent nothing, so evaluation can
 * continue without an operator. A receipt is reserved before every send, so a
 * run without receipts never contacted a receiver.
 *
 * Without a destination, the staged results are complete and are committed.
 * With one, a planned notification may still be owed: leave the results
 * uncommitted so the next evaluation covers the window again. Do the same if
 * the snapshot cannot be read, since the destination is then unknown.
 */
export async function recoverUnsentExecution(
  alert: Pick<IAlert, 'executionErrors'>,
  run: mongoose.HydratedDocument<IDetectionExecution>,
  session: mongoose.ClientSession,
) {
  if (run.notifications.length > 0) return false;
  const snapshot = run.histories?.length
    ? await loadExecutionSnapshot(run, session)
    : null;
  if (
    snapshot &&
    snapshot.rule.channel?.type == null &&
    run.histories?.length
  ) {
    const kept = (alert.executionErrors ?? [])
      .map(({ timestamp, type, message }) => ({ timestamp, type, message }))
      .filter(error => !error.message.startsWith(EXECUTION_HOLD_PREFIX));
    await commitExecutionHistories(run, run.histories, kept, session);
  }
  run.status = 'reconciled';
  run.finishedAt ??= new Date();
  run.expiresAt = await expiryUnlessLinked(run, session);
  run.version++;
  await run.save({ session });
  await clearExecutionHold(run, session);
  return true;
}
