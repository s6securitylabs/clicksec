import type mongoose from 'mongoose';

import Case from '@/models/case';
import DetectionExecution, {
  executionExpiry,
  type IDetectionExecution,
} from '@/models/detectionExecution';

/**
 * The expiry date for an execution that is finishing now, or undefined when a
 * case needs it kept. A finding can be linked while its execution is held, or
 * after a failed attempt that is later retried, so finishing must not put back
 * an expiry that linking removed. Cases made before executions recorded their
 * links are found through the case itself.
 */
export async function expiryUnlessLinked(
  run: Pick<IDetectionExecution, '_id' | 'team' | 'caseIds'>,
  session: mongoose.ClientSession,
) {
  if (run.caseIds?.length) return undefined;
  const linked = await Case.exists({
    team: run.team,
    'findings.executionId': run._id,
  }).session(session);
  return linked ? undefined : executionExpiry();
}

/** Keep an execution for a case. False means it has already been removed. */
export async function keepExecutionForCase(
  run: Pick<IDetectionExecution, '_id' | 'team' | 'alert'>,
  caseId: mongoose.Types.ObjectId,
  session: mongoose.ClientSession,
) {
  const result = await DetectionExecution.updateOne(
    { _id: run._id, team: run.team, alert: run.alert },
    { $addToSet: { caseIds: caseId }, $unset: { expiresAt: 1 } },
    { session },
  );
  return result.matchedCount === 1;
}

/**
 * Let go of the executions a deleted case was keeping. They get a full expiry
 * period from now, unless another case still needs them or they are unfinished.
 */
export async function releaseExecutionsFromCase(
  team: string,
  caseId: mongoose.Types.ObjectId,
  executionIds: string[],
  session: mongoose.ClientSession,
) {
  const runs = await DetectionExecution.find({
    _id: { $in: executionIds },
    team,
    caseIds: caseId,
  })
    .select('team status caseIds')
    .session(session)
    .lean();
  for (const run of runs) {
    const caseIds = run.caseIds?.filter(id => !id.equals(caseId)) ?? [];
    const finished = ['completed', 'failed', 'reconciled'].includes(run.status);
    const expiresAt = finished
      ? await expiryUnlessLinked({ ...run, caseIds }, session)
      : undefined;
    await DetectionExecution.updateOne(
      { _id: run._id, team },
      { $pull: { caseIds: caseId }, ...(expiresAt && { $set: { expiresAt } }) },
      { session },
    );
  }
}
