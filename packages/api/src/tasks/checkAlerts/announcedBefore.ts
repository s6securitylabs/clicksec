import mongoose from 'mongoose';

import { AlertState } from '@/models/alert';
import AlertHistory from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';

/**
 * Which channels an older release has already told about these groups. Those
 * releases sent during the check and kept a receipt for each message. Without
 * this, the first check after an upgrade would announce every open problem
 * again, and one that has ended would never get its recovery.
 *
 * Groups without an answer have not been announced.
 */
export async function findAnnouncedBefore(
  teamId: string,
  alertId: string,
  groups: string[],
): Promise<Map<string, string[]>> {
  const announced = new Map<string, string[]>();
  if (groups.length === 0) return announced;
  const scope = {
    alert: new mongoose.Types.ObjectId(alertId),
    group: { $in: groups.includes('') ? [...groups, null] : groups },
    state: { $ne: AlertState.ERROR },
    // Found late, in a missed period: says nothing about the present problem.
    gap: { $exists: false },
  };
  const last = await AlertHistory.aggregate<{
    _id: string | null;
    fired: Date | null;
    ended: Date | null;
  }>([
    { $match: scope },
    {
      $group: {
        _id: '$group',
        fired: {
          $max: { $cond: [{ $eq: ['$fired', true] }, '$createdAt', null] },
        },
        ended: {
          $max: {
            $cond: [{ $eq: ['$state', AlertState.OK] }, '$createdAt', null],
          },
        },
      },
    },
  ]);
  // A message from before the last recovery belongs to an earlier problem.
  const open = last.filter(
    ({ fired, ended }) => fired != null && (ended == null || fired > ended),
  );
  if (open.length === 0) return announced;
  const findings = await AlertHistory.find({
    alert: scope.alert,
    $or: open.map(({ _id, fired }) => ({ group: _id, createdAt: fired })),
    fired: true,
    gap: scope.gap,
    executionId: { $type: 'string' },
  })
    .select('group executionId')
    .lean();
  const runs = await DetectionExecution.find({
    _id: { $in: [...new Set(findings.map(one => one.executionId))] },
    team: teamId,
    alert: alertId,
  })
    .select('notifications')
    .lean();
  const receipts = new Map(runs.map(run => [run._id, run.notifications]));
  for (const { group = '', executionId = '' } of findings) {
    const reached = (receipts.get(executionId) ?? [])
      .filter(
        receipt =>
          receipt.group === (group ?? '') &&
          receipt.state === AlertState.ALERT &&
          receipt.status === 'acknowledged',
      )
      .map(receipt => receipt.targetId);
    if (reached.length > 0) announced.set(group ?? '', reached);
  }
  return announced;
}
