import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { getNonNullUserWithTeam } from '@/middleware/auth';
import { teamIdOf } from '@/storage/core';
import {
  addFavorite,
  listFavorites,
  removeFavorite,
} from '@/storage/dashboards';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router();

const resourceTypeSchema = z.enum(['dashboard', 'savedSearch']);

router.get('/', async (req, res, next) => {
  try {
    const { teamId, userId } = getNonNullUserWithTeam(req);

    const favorites = await listFavorites(teamIdOf(teamId), userId.toString());

    return res.json(favorites);
  } catch (e) {
    next(e);
  }
});

router.put(
  '/',
  validateRequest({
    body: z.object({
      resourceType: resourceTypeSchema,
      resourceId: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);

      const favorite = await addFavorite(
        teamIdOf(teamId),
        userId.toString(),
        req.body,
      );

      return res.json(favorite);
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  '/:resourceType/:resourceId',
  validateRequest({
    params: z.object({
      resourceType: resourceTypeSchema,
      resourceId: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);

      await removeFavorite(teamIdOf(teamId), userId.toString(), req.params);

      return res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

export default router;
