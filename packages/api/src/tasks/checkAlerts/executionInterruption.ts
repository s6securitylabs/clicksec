import { AlertErrorType } from '@hyperdx/common-utils/dist/types';
import type mongoose from 'mongoose';

import DetectionExecution, {
  type IDetectionExecution,
} from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import { expiryUnlessLinked } from '@/tasks/checkAlerts/executionRetention';
import { executionTransaction } from '@/tasks/checkAlerts/executionTransactions';
import { getCounter } from '@/utils/instrumentation';

const interrupted = getCounter('hyperdx.detections.interrupted_executions', {
  description:
    'Evaluations closed by the alert task after their lease ran out.',
});

const MESSAGE =
  'This check did not finish, for example because ClickSec restarted or the check ran too long. It saved no findings and sent nothing.';

/**
 * Close an evaluation that ended without a result, so that it can expire.
 * Returns false, and changes nothing, if it had results or any notification
 * receipt. Those may need an operator.
 *
 * The caller must own the lease, or know that it has expired. An expired lease
 * is enough: its owner can no longer save results or send anything, even if it
 * is still running. `failed` is the outcome that lets the same window be
 * evaluated again.
 */
export async function closeInterruptedExecution(
  run: mongoose.HydratedDocument<IDetectionExecution>,
  session: mongoose.ClientSession,
) {
  if (
    run.status !== 'evaluating' ||
    run.notifications.length > 0 ||
    run.histories?.length
  )
    return false;
  const at = new Date();
  const errors = [
    { timestamp: at, type: AlertErrorType.UNKNOWN, message: MESSAGE },
  ];
  run.status = 'failed';
  run.finishedAt = at;
  run.evaluationErrors = errors;
  run.failureCount = (run.failureCount ?? 0) + 1;
  run.lastFailure = { at, errors };
  run.expiresAt = await expiryUnlessLinked(run, session);
  run.version++;
  await run.save({ session });
  return true;
}

/**
 * Close evaluations whose worker has gone. The next window of the same
 * detection normally does this, but there is none once a detection has been
 * disabled or deleted, and a held detection waits. There is at most one lease for each detection,
 * and it is removed when an evaluation ends, so this usually reads nothing.
 */
export async function closeInterruptedExecutions(now = new Date()) {
  const expired = await DetectionExecutionLease.find({
    until: { $lte: now },
  }).lean();
  let closed = 0;
  for (const { _id, executionId, token } of expired) {
    const done = await executionTransaction(async session => {
      const run = await DetectionExecution.findOne({
        _id: executionId,
        token,
      }).session(session);
      if (!run || !(await closeInterruptedExecution(run, session)))
        return false;
      // A worker that took the lease in the meantime changed its token. Undo
      // the change above by leaving the transaction.
      const { deletedCount } = await DetectionExecutionLease.deleteOne(
        { _id, token, until: { $lte: now } },
        { session },
      );
      if (deletedCount !== 1)
        throw new Error('Detection execution lease changed while closing');
      return true;
    });
    if (done) closed++;
  }
  if (closed > 0) interrupted.add(closed);
  return { closed };
}
