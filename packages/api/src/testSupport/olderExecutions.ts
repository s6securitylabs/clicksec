import { randomUUID } from 'node:crypto';

import type { IAlertHistory } from '@/models/alertHistory';
import DetectionExecution, {
  type DetectionNotification,
} from '@/models/detectionExecution';
import type { DetectionExecutionClaim } from '@/tasks/checkAlerts/executionOwnership';
import { fenceDetectionExecution } from '@/tasks/checkAlerts/executionTransactions';

// Releases before the sender sent messages during the check. They saved the
// findings first and kept a receipt for each message on the execution. Checks
// that such a release left behind must still work, so these write the same.

async function change(
  claim: DetectionExecutionClaim,
  update: Record<string, unknown>,
) {
  const session = await DetectionExecution.db.startSession();
  try {
    let owned = false;
    await session.withTransaction(async () => {
      owned = (await fenceDetectionExecution(claim, session)) != null;
      if (owned)
        await DetectionExecution.updateOne({ _id: claim.executionId }, update, {
          session,
        });
    });
    return owned;
  } finally {
    await session.endSession();
  }
}

export const stageOlderResults = (
  claim: DetectionExecutionClaim,
  histories: IAlertHistory[],
) =>
  change(claim, {
    $set: { histories, status: 'persisting' },
    $inc: { version: 1 },
  });

/** The receipt of one message. `uncertain` until its result was known. */
export const addOlderReceipt = (
  claim: DetectionExecutionClaim,
  receipt: Pick<DetectionNotification, 'group' | 'state' | 'targetId'> & {
    status?: DetectionNotification['status'];
  },
) =>
  change(claim, {
    $push: {
      notifications: {
        status: 'uncertain',
        ...receipt,
        key: randomUUID().replaceAll('-', '').repeat(2),
        reservedAt: new Date(),
      },
    },
    $inc: { version: 1 },
  });
