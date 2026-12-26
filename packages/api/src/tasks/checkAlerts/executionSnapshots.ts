import mongoose from 'mongoose';
import ms from 'ms';

import DetectionExecution, {
  type DetectionExecutionSnapshot,
  type IDetectionExecution,
} from '@/models/detectionExecution';
import DetectionRuleSnapshot, {
  nextSnapshotReview,
  plainSnapshot,
  ruleSnapshotId,
} from '@/models/detectionRuleSnapshot';
import { executionTransaction } from '@/tasks/checkAlerts/executionTransactions';
import { getCounter } from '@/utils/instrumentation';
import logger from '@/utils/logger';

const reviews = getCounter('hyperdx.detections.rule_snapshot_reviews', {
  description: 'Stored rule snapshots reviewed for removal, by outcome.',
});

/**
 * Store what an execution is about to evaluate, or find the copy already
 * stored, and return its id. Call it in the transaction that saves the
 * execution, so neither can exist without the other.
 *
 * Writing to a record that is due for review is what makes removal safe. The
 * review deletes only records whose `reviewAt` has passed, and this moves that
 * date in the same transaction, so MongoDB refuses one of the two and retries
 * it.
 */
export async function keepRuleSnapshot(
  input: {
    team: string;
    alert: string;
    ruleVersion: number;
    snapshot: DetectionExecutionSnapshot;
  },
  session: mongoose.ClientSession,
  now = new Date(),
) {
  const _id = ruleSnapshotId(input);
  const stored = await DetectionRuleSnapshot.findById(_id)
    .select('reviewAt')
    .session(session)
    .lean();
  if (!stored) {
    await DetectionRuleSnapshot.create(
      [
        {
          ...input,
          _id,
          snapshot: plainSnapshot(input.snapshot),
          reviewAt: nextSnapshotReview(now),
        },
      ],
      { session },
    );
  } else if (stored.reviewAt.getTime() < now.getTime() + ms('31d')) {
    // At most one write a day for each rule version in use.
    await DetectionRuleSnapshot.updateOne(
      { _id },
      { $set: { reviewAt: nextSnapshotReview(now) } },
      { session },
    );
  }
  return _id;
}

/**
 * The rule, query and Source an execution used. Records written before
 * snapshots were shared carry their own copy. Returns null when no trustworthy
 * copy exists; callers must not fall back to the current rule.
 */
export async function loadExecutionSnapshot(
  run: Pick<
    IDetectionExecution,
    '_id' | 'team' | 'alert' | 'ruleVersion' | 'snapshot' | 'snapshotId'
  >,
  session: mongoose.ClientSession | null = null,
): Promise<DetectionExecutionSnapshot | null> {
  if (run.snapshot) return run.snapshot;
  const stored = run.snapshotId
    ? await DetectionRuleSnapshot.findOne({
        _id: run.snapshotId,
        team: run.team,
        alert: run.alert,
        ruleVersion: run.ruleVersion,
      })
        .session(session)
        .lean()
    : null;
  // The id is a hash of the content, so this also catches a changed record.
  if (stored && ruleSnapshotId(stored) === stored._id) return stored.snapshot;
  logger.error(
    { executionId: run._id, teamId: String(run.team), found: stored != null },
    'Detection execution rule snapshot unavailable',
  );
  return null;
}

/**
 * Remove stored snapshots that no execution refers to. Held, unfinished and
 * case-linked executions stay in the collection, so their snapshots do too.
 * Records still in use are looked at again the next day, which also stops them
 * from crowding out others when there are more than one batch.
 */
export async function removeUnusedRuleSnapshots(now = new Date(), limit = 100) {
  const due = await DetectionRuleSnapshot.find({ reviewAt: { $lte: now } })
    .select('_id')
    .sort({ reviewAt: 1 })
    .limit(limit)
    .lean();
  const result = { removed: 0, kept: 0 };
  for (const { _id } of due) {
    const outcome = await executionTransaction(async session => {
      const inUse = await DetectionExecution.exists({
        snapshotId: _id,
      }).session(session);
      if (inUse) {
        await DetectionRuleSnapshot.updateOne(
          { _id, reviewAt: { $lte: now } },
          { $set: { reviewAt: new Date(now.getTime() + ms('1d')) } },
          { session },
        );
        return 'kept' as const;
      }
      const { deletedCount } = await DetectionRuleSnapshot.deleteOne(
        { _id, reviewAt: { $lte: now } },
        { session },
      );
      return deletedCount === 1 ? ('removed' as const) : ('kept' as const);
    });
    result[outcome]++;
    reviews.add(1, { outcome });
  }
  return result;
}
