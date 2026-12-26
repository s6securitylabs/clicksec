import { effectiveRole } from '@hyperdx/common-utils/dist/governancePermissions';
import express from 'express';
import { validateRequest } from 'zod-express-middleware';

import { listTeamArchiveExpiryCandidates } from '@/governance/archiveExpiryCandidates';
import {
  archiveExpiryStartBody,
  listTeamArchiveExpiryJobs,
  readTeamArchiveExpiryJob,
  reconcileTeamArchiveExpiryJob,
  startTeamArchiveExpiry,
} from '@/governance/archiveExpiryJobs';
import {
  retentionJobBody,
  retentionJobParams,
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
router.get('/archive-expiry-jobs', async (req, res, next) => {
  try {
    res.json(await listTeamArchiveExpiryJobs(actor(req, res)));
  } catch (error) {
    next(error);
  }
});
router.get('/archive-expiry-candidates', async (req, res, next) => {
  try {
    res.json(await listTeamArchiveExpiryCandidates(actor(req, res)));
  } catch (error) {
    next(error);
  }
});
router.post(
  '/archive-expiry-jobs',
  validateRequest({ body: archiveExpiryStartBody }),
  async (req, res, next) => {
    try {
      res
        .status(201)
        .json(
          await startTeamArchiveExpiry(
            actor(req, res),
            archiveExpiryStartBody.parse(req.body),
          ),
        );
    } catch (error) {
      next(error);
    }
  },
);
router.get(
  '/archive-expiry-jobs/:jobId',
  validateRequest({ params: retentionJobParams }),
  async (req, res, next) => {
    try {
      res.json(
        await readTeamArchiveExpiryJob(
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
  '/archive-expiry-jobs/:jobId/reconcile',
  validateRequest({ params: retentionJobParams, body: retentionJobBody }),
  async (req, res, next) => {
    try {
      res.json(
        await reconcileTeamArchiveExpiryJob(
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
