import { effectiveRole } from '@hyperdx/common-utils/dist/governancePermissions';
import express from 'express';
import { validateRequest } from 'zod-express-middleware';

import {
  holdBody,
  holdParams,
  holdTeamStorage,
  readTeamStoragePolicy,
  releaseTeamHold,
  retentionBody,
  setTeamRetention,
} from '@/governance/policyOperations';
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
router.get('/storage-policy', async (req, res, next) => {
  try {
    res.json(await readTeamStoragePolicy(actor(req, res)));
  } catch (error) {
    next(error);
  }
});
router.patch(
  '/storage-policy',
  validateRequest({ body: retentionBody }),
  async (req, res, next) => {
    try {
      res.json(
        await setTeamRetention(actor(req, res), retentionBody.parse(req.body)),
      );
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/storage-policy/holds',
  validateRequest({ body: holdBody }),
  async (req, res, next) => {
    try {
      res.json(
        await holdTeamStorage(actor(req, res), holdBody.parse(req.body)),
      );
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/storage-policy/holds/:holdId/release',
  validateRequest({ body: holdBody, params: holdParams }),
  async (req, res, next) => {
    try {
      res.json(
        await releaseTeamHold(
          actor(req, res),
          holdParams.parse(req.params).holdId,
          holdBody.parse(req.body),
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);
export default router;
