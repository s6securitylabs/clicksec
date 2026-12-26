import { DetectionCorrelationSchema } from '@hyperdx/common-utils/dist/detectionCorrelation';
import mongoose from 'mongoose';

import { CASE_FINDINGS_ENABLED } from '@/config';
import { caseReferenceLimit } from '@/controllers/caseEvidencePins';
import { evaluatedFindingCorrelationContext } from '@/controllers/caseFindingCorrelationContext';
import {
  evaluatedFindingSearchContext,
  evaluatedFindingSourceSnapshot,
} from '@/controllers/caseFindingSearchContext';
import Alert from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import Case, { type ICaseFinding } from '@/models/case';
import DetectionExecution from '@/models/detectionExecution';
import { keepExecutionForCase } from '@/tasks/checkAlerts/executionRetention';
import { loadExecutionSnapshot } from '@/tasks/checkAlerts/executionSnapshots';
import { executionTransaction } from '@/tasks/checkAlerts/executionTransactions';
import { Api404Error, BaseError, StatusCode } from '@/utils/errors';

const refuse = (message: string): never => {
  throw new BaseError(
    'Finding unavailable',
    StatusCode.CONFLICT,
    true,
    message,
  );
};

/** Historical authority comes from a committed owned execution, never from
 * today's rule or Source. Cases retain this metadata after history retention. */
export async function attachHistoricalFinding(
  team: string,
  caseId: string,
  historyId: string,
  actorId: string,
) {
  const history = await AlertHistory.findOne({
    _id: historyId,
    $or: [{ team }, { team: { $exists: false } }],
  }).lean();
  if (!history) throw new Api404Error('Finding unavailable');
  if (!history.team) {
    if (!(await Alert.exists({ _id: history.alert, team })))
      throw new Api404Error('Finding unavailable');
    return refuse(
      'This legacy history has no verified evaluated-rule snapshot',
    );
  }
  const run = history.executionId
    ? await DetectionExecution.findOne({
        _id: history.executionId,
        team,
        alert: history.alert,
      }).lean()
    : null;
  if (
    !run ||
    history.ruleVersion !== run.ruleVersion ||
    run.dateRange.length !== 2
  )
    return refuse('This finding has no verified evaluated-rule snapshot');
  const snapshot = await loadExecutionSnapshot(run);
  if (!snapshot)
    return refuse('This finding has no verified evaluated-rule snapshot');
  if (CASE_FINDINGS_ENABLED && snapshot.rule.correlation != null) {
    const correlation = DetectionCorrelationSchema.safeParse(
      snapshot.rule.correlation,
    );
    if (!correlation.success || correlation.data.shape !== 'ordered-pair.v1')
      return refuse(
        'This correlation shape is unavailable in this installation scope',
      );
  }
  const source = snapshot.source;
  const sourceSnapshot = source
    ? evaluatedFindingSourceSnapshot(source)
    : undefined;
  const from = run.dateRange[0]!.getTime();
  const to = run.dateRange[1]!.getTime();
  if (
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    to <= from ||
    to - from > 31 * 86400000
  )
    return refuse('The evaluated finding window is unavailable');
  // The search in a case goes by the time written in the logs. A check by
  // arrival time can have counted logs that were written long before it.
  const times = history.eventTimes;
  // One log with a badly wrong date must not push the real ones out of the 31
  // days that a search may cover, so the evaluated window always stays in it.
  const searchFrom = Math.max(
    times ? Math.min(from, times.first.getTime()) : from,
    to - 31 * 86400000,
  );
  const searchTo = Math.min(
    times ? Math.max(to, times.last.getTime() + 1) : to,
    searchFrom + 31 * 86400000,
  );
  const finding: ICaseFinding = {
    alertId: history.alert,
    alertHistoryId: history._id,
    executionId: run._id,
    name: snapshot.rule.name || 'Detection finding',
    version: run.ruleVersion,
    ruleSnapshot: snapshot.rule,
    state: history.state,
    counts: history.counts,
    lastValues: history.lastValues?.map(({ startTime, count }) => ({
      startTime,
      count,
    })),
    group: history.group,
    fired: history.fired === true,
    suppressed: history.suppressed === true,
    evaluatedAt: history.createdAt,
    executionStatus: run.status,
    ...(source && {
      sourceId: new mongoose.Types.ObjectId(source.sourceId),
      sourceSnapshot,
    }),
    searchContext: evaluatedFindingSearchContext(
      snapshot.query,
      searchFrom,
      searchTo,
    ),
    ...(snapshot.rule.correlation != null && {
      correlationContext: evaluatedFindingCorrelationContext(
        snapshot.query,
        snapshot.rule.correlation,
        history.group,
        from,
        to,
        sourceSnapshot?.timestampValueExpression,
      ),
    }),
    addedAt: new Date(),
    addedBy: new mongoose.Types.ObjectId(actorId),
  };
  if (Buffer.byteLength(JSON.stringify(finding)) > 128 * 1024)
    return refuse('The finding metadata exceeds the case attachment limit');
  // The case and the execution it relies on change together. Otherwise the
  // execution could expire just after its finding was linked.
  return executionTransaction(async session => {
    const updated = await Case.findOneAndUpdate(
      {
        _id: caseId,
        team,
        $and: [
          caseReferenceLimit,
          { $expr: { $lt: [{ $bsonSize: '$$ROOT' }, 8 * 1024 * 1024] } },
        ],
        findings: { $not: { $elemMatch: { alertHistoryId: history._id } } },
      },
      { $push: { findings: finding } },
      { new: true, runValidators: true, session },
    );
    const existing =
      updated ?? (await Case.findOne({ _id: caseId, team }).session(session));
    if (!existing) throw new Api404Error('Investigation unavailable');
    if (
      !updated &&
      !existing.findings?.some(
        item => item.alertHistoryId?.toString() === historyId,
      )
    )
      return refuse('The case reference or metadata limit was reached');
    if (!(await keepExecutionForCase(run, existing._id, session)))
      return refuse('This finding has no verified evaluated-rule snapshot');
    return existing;
  });
}
