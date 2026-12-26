import { effectiveRole } from '@hyperdx/common-utils/dist/governancePermissions';
import express from 'express';
import { validateRequest } from 'zod-express-middleware';

import { cancelTeamHotRetentionJob } from '@/governance/hotRetentionCancellationApi';
import {
  listTeamHotRetentionJobs,
  readTeamHotRetentionJob,
  reconcileTeamHotRetentionJob,
  retentionJobBody,
  retentionJobParams,
  startTeamHotRetention,
} from '@/governance/hotRetentionJobs';
import { getNonNullUserWithTeam } from '@/middleware/auth';

const router = express.Router();
function actor(req: express.Request, res: express.Response) {
  const { teamId, userId } = getNonNullUserWithTeam({ user: req.user });
  return {
    teamId: teamId.toString(),
    actorId: userId.toString(),
    role: effectiveRole(req.user ?? {}),
    ...(typeof res.locals.clicksecAuditId === 'string'
      ? { parentCorrelationId: res.locals.clicksecAuditId }
      : {}),
  };
}
router.get('/retention-jobs', async (req, res, next) => {
  try {
    res.json(await listTeamHotRetentionJobs(actor(req, res)));
  } catch (error) {
    next(error);
  }
});
router.post(
  '/retention-jobs',
  validateRequest({ body: retentionJobBody }),
  async (req, res, next) => {
    try {
      res
        .status(201)
        .json(
          await startTeamHotRetention(
            actor(req, res),
            retentionJobBody.parse(req.body),
          ),
        );
    } catch (error) {
      next(error);
    }
  },
);
router.get(
  '/retention-jobs/:jobId',
  validateRequest({ params: retentionJobParams }),
  async (req, res, next) => {
    try {
      res.json(
        await readTeamHotRetentionJob(
          actor(req, res),
          retentionJobParams.parse(req.params).jobId,
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/retention-jobs/:jobId/reconcile',
  validateRequest({ body: retentionJobBody, params: retentionJobParams }),
  async (req, res, next) => {
    try {
      res.json(
        await reconcileTeamHotRetentionJob(
          actor(req, res),
          retentionJobParams.parse(req.params).jobId,
          retentionJobBody.parse(req.body),
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/retention-jobs/:jobId/cancel',
  validateRequest({ body: retentionJobBody, params: retentionJobParams }),
  async (req, res, next) => {
    try {
      res.json(
        await cancelTeamHotRetentionJob(
          actor(req, res),
          retentionJobParams.parse(req.params).jobId,
          retentionJobBody.parse(req.body),
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);
export default router;
