import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  cancelCoreRetention,
  changeCorePolicy,
  publicCoreStorage,
  startCoreRetention,
} from '@/governance/singleNodeHotRetention';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import {
  coreChangeBody,
  coreProfile,
  coreRetentionBody,
} from '@/services/singleNodeHotContract';
import { readCoreStorage } from '@/services/singleNodeHotStorage';

const router = express.Router();
router.use((_req, res, next) => (coreProfile() ? next() : res.sendStatus(404)));
function actor(req: express.Request) {
  const { teamId, userId } = getNonNullUserWithTeam({ user: req.user });
  return { teamId: teamId.toString(), actorId: userId.toString() };
}
router.get('/policy', async (req, res, next) => {
  try {
    res.json(publicCoreStorage(await readCoreStorage(actor(req).teamId)));
  } catch (error) {
    next(error);
  }
});
router.patch(
  '/policy',
  validateRequest({ body: coreRetentionBody }),
  async (req, res, next) => {
    try {
      res.json(await changeCorePolicy(actor(req), req.body, 'retention'));
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/holds',
  validateRequest({ body: coreChangeBody }),
  async (req, res, next) => {
    try {
      res.json(await changeCorePolicy(actor(req), req.body, 'hold'));
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/holds/:holdId/release',
  validateRequest({
    body: coreChangeBody,
    params: z.strictObject({ holdId: z.string().uuid() }),
  }),
  async (req, res, next) => {
    try {
      res.json(
        await changeCorePolicy(
          actor(req),
          req.body,
          'release',
          req.params.holdId,
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/retention',
  validateRequest({ body: coreChangeBody }),
  async (req, res, next) => {
    try {
      res.status(202).json(await startCoreRetention(actor(req), req.body));
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/retention/:jobId/cancel',
  validateRequest({
    body: coreChangeBody,
    params: z.strictObject({ jobId: z.string().uuid() }),
  }),
  async (req, res, next) => {
    try {
      res
        .status(202)
        .json(
          await cancelCoreRetention(actor(req), req.body, req.params.jobId),
        );
    } catch (error) {
      next(error);
    }
  },
);
export default router;
