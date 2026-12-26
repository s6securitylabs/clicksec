import express from 'express';
import { validateRequest } from 'zod-express-middleware';

import { readTeamUsage, usagePrices } from '@/governance/usageService';
import { getNonNullUserWithTeam } from '@/middleware/auth';

const router = express.Router();
router.get('/usage', async (req, res, next) => {
  try {
    const { teamId, userId } = getNonNullUserWithTeam({ user: req.user });
    res.json(
      await readTeamUsage(
        { teamId: teamId.toString(), actorId: userId.toString() },
        {},
      ),
    );
  } catch (error) {
    next(error);
  }
});
router.post(
  '/usage',
  validateRequest({ body: usagePrices }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam({ user: req.user });
      res.json(
        await readTeamUsage(
          { teamId: teamId.toString(), actorId: userId.toString() },
          usagePrices.parse(req.body),
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);
export default router;
