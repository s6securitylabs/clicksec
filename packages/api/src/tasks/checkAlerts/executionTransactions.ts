import type mongoose from 'mongoose';

import DetectionExecution from '@/models/detectionExecution';
import DetectionExecutionLease from '@/models/detectionExecutionLease';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';
export const DETECTION_LEASE_MS = 5 * 60000;
export async function executionTransaction<T>(
  run: (session: mongoose.ClientSession) => Promise<T>,
): Promise<T> {
  const session = await DetectionExecution.db.startSession();
  try {
    let result: T | undefined;
    await session.withTransaction(
      async () => {
        result = await run(session);
      },
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
    );
    if (result === undefined)
      throw new Error('Detection execution transaction was not acknowledged');
    return result;
  } finally {
    await session.endSession();
  }
}
export const executionScope = (claim: DetectionExecutionClaim) => ({
  _id: claim.executionId,
  team: claim.teamId,
  alert: claim.alertId,
  token: claim.token,
});
export async function fenceDetectionExecution(
  claim: DetectionExecutionClaim,
  session: mongoose.ClientSession,
) {
  const now = new Date();
  return DetectionExecutionLease.findOneAndUpdate(
    {
      _id: claim.leaseId,
      team: claim.teamId,
      alert: claim.alertId,
      token: claim.token,
      until: { $gt: now },
    },
    { $set: { until: new Date(now.getTime() + DETECTION_LEASE_MS) } },
    { new: true, session },
  );
}
