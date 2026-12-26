import express from 'express';
import { z } from 'zod';
import { processRequest } from 'zod-express-middleware';

// Declares what a signed-in user is on a request.
import type {} from '@/middleware/auth';
import type { ObjectId } from '@/models';
import Alert from '@/models/alert';
import AlertGap from '@/models/alertGap';
import AlertHistory from '@/models/alertHistory';
import DetectionExecution from '@/models/detectionExecution';
import { teamIdOf } from '@/storage/core';
import { listAlertDeliveries } from '@/storage/notifications';
import { isSenderRunning } from '@/storage/notifications/allTeams';
import { summarizeExecutionHealth } from '@/tasks/checkAlerts/executionHealth';
import { reconcileDetectionExecution } from '@/tasks/checkAlerts/executionOwnership';
import { estimateWindowCost } from '@/tasks/checkAlerts/windowCost';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router({ mergeParams: true });
const FINDINGS_LIMIT = 100;
const DELIVERIES_LIMIT = 50;
const GAPS_LIMIT = 20;

/**
 * The newest findings of a detection. The index on alert and createdAt cannot
 * also order records with the same time by _id, so asking for both at once
 * reads the whole history. Ask for the time order only. Records with the same
 * time as the last one may be missing then, so read those again in full order.
 */
export async function latestFindings(alert: string, team: ObjectId) {
  const scope = { alert, team, executionId: { $type: 'string' as const } };
  const fields =
    '_id createdAt state counts lastValues group fired suppressed suppressedBy analytics errors executionId ruleVersion timeBasis eventTimes uncheckedLogs gap';
  const newest = await AlertHistory.find(scope)
    .select(fields)
    .sort({ createdAt: -1 })
    .limit(FINDINGS_LIMIT)
    .lean();
  const oldest = newest.at(FINDINGS_LIMIT - 1);
  if (!oldest) {
    // This is all there is. Looking again could read a long history twice.
    return newest.sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        b._id.toString().localeCompare(a._id.toString()),
    );
  }
  return AlertHistory.find({ ...scope, createdAt: { $gte: oldest.createdAt } })
    .select(fields)
    .sort({ createdAt: -1, _id: -1 })
    .limit(FINDINGS_LIMIT)
    .lean();
}

const params = z.object({ id: objectIdSchema });
router.get('/findings', processRequest({ params }), async (req, res, next) => {
  try {
    const team = req.user?.team;
    if (!team) return res.sendStatus(403);
    if (!(await Alert.exists({ _id: req.params.id, team })))
      return res.sendStatus(404);
    const data = await latestFindings(req.params.id, team);
    return res.json({ data, limit: FINDINGS_LIMIT });
  } catch (error) {
    next(error);
  }
});
router.get(
  '/window-cost',
  processRequest({ params }),
  async (req, res, next) => {
    try {
      const team = req.user?.team;
      if (!team) return res.sendStatus(403);
      const alert = await Alert.findOne({
        _id: req.params.id,
        team,
        tombstonedAt: { $exists: false },
      });
      if (!alert) return res.sendStatus(404);
      return res.json({ data: await estimateWindowCost(alert) });
    } catch (error) {
      next(error);
    }
  },
);
router.get('/gaps', processRequest({ params }), async (req, res, next) => {
  try {
    const team = req.user?.team;
    if (!team) return res.sendStatus(403);
    if (!(await Alert.exists({ _id: req.params.id, team })))
      return res.sendStatus(404);
    const data = await AlertGap.find({
      alert: req.params.id,
      team,
      // The findings show which late logs are still unchecked.
      late: { $exists: false },
    })
      .select('_id from to checkedTo leftOut matches finishedAt')
      .sort({ from: -1 })
      .limit(GAPS_LIMIT)
      .lean();
    return res.json({ data, limit: GAPS_LIMIT });
  } catch (error) {
    next(error);
  }
});
router.get(
  '/executions',
  processRequest({ params }),
  async (req, res, next) => {
    try {
      const team = req.user?.team;
      if (!team) return res.sendStatus(403);
      if (!(await Alert.exists({ _id: req.params.id, team })))
        return res.sendStatus(404);
      const scope = { alert: req.params.id, team };
      const fields =
        '_id status version windowStart dateRange ruleVersion notifications decisions evaluationErrors shortened finishedAt failureCount lastFailure gap createdAt updatedAt';
      const checks = await DetectionExecution.find({
        ...scope,
        gap: { $exists: false },
      })
        .select(fields)
        .sort({ windowStart: -1 })
        .limit(50)
        .lean();
      // The work on a missed period says nothing about the present checks. But
      // if it waits for a decision, no check runs, and its window can be old.
      const held = await DetectionExecution.find({
        ...scope,
        gap: { $exists: true },
        status: 'needs_reconciliation',
      })
        .select(fields)
        .limit(10)
        .lean();
      const data = [...held, ...checks];
      return res.json({
        data,
        limit: 50,
        evaluationHealth: summarizeExecutionHealth(data, 50),
      });
    } catch (error) {
      next(error);
    }
  },
);
// The newest messages of an alert, and whether waiting ones are being sent.
router.get(
  '/deliveries',
  processRequest({ params }),
  async (req, res, next) => {
    try {
      const team = req.user?.team;
      if (!team) return res.sendStatus(403);
      if (!(await Alert.exists({ _id: req.params.id, team })))
        return res.sendStatus(404);
      const [data, senderRunning] = await Promise.all([
        listAlertDeliveries(teamIdOf(team), req.params.id, DELIVERIES_LIMIT),
        // The list is worth showing without it, so null stands for unknown.
        isSenderRunning().catch(() => null),
      ]);
      return res.json({ data, limit: DELIVERIES_LIMIT, senderRunning });
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/executions/:executionId/reconcile',
  processRequest({
    params: params.extend({ executionId: z.string().min(1).max(128) }),
    body: z
      .object({
        expectedVersion: z.number().int().positive(),
        action: z.enum(['confirm_delivered', 'confirm_not_delivered']),
        reason: z.string().trim().min(1).max(2048),
      })
      .strict(),
  }),
  async (req, res, next) => {
    try {
      const user = req.user;
      if (!user?.team) return res.sendStatus(403);
      const run = await reconcileDetectionExecution({
        ...req.body,
        teamId: user.team.toString(),
        alertId: req.params.id,
        executionId: req.params.executionId,
        actorId: user._id.toString(),
      });
      if (!run) return res.sendStatus(404);
      return res.json({
        data: { _id: run.id, version: run.version, status: run.status },
      });
    } catch (error) {
      if (
        error instanceof Error &&
        /version conflict|does not require reconciliation/.test(error.message)
      )
        return res
          .status(409)
          .json({ message: 'Execution changed; reload before reconciling' });
      next(error);
    }
  },
);
export default router;
