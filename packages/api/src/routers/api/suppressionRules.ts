import express from 'express';
import { z } from 'zod';
import { processRequest } from 'zod-express-middleware';

import {
  createSuppressionRule,
  deleteSuppressionRule,
  DuplicateEnabledRuleError,
  listSuppressionRules,
  updateSuppressionRule,
} from '@/controllers/suppressionRules';
import { MAX_SUPPRESSION_WINDOW_MINUTES } from '@/tasks/checkAlerts/suppression';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router();

const windowMinutesSchema = z
  .number()
  .int()
  .positive()
  .max(MAX_SUPPRESSION_WINDOW_MINUTES);

router.get('/', async (req, res, next) => {
  try {
    const teamId = req.user?.team;
    if (teamId == null) return res.sendStatus(403);
    return res.json({ data: await listSuppressionRules(teamId.toString()) });
  } catch (e) {
    next(e);
  }
});

router.post(
  '/',
  processRequest({
    body: z.object({
      alertId: objectIdSchema,
      name: z.string().min(1).max(256),
      windowMinutes: windowMinutesSchema,
      enabled: z.boolean().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) return res.sendStatus(403);
      const rule = await createSuppressionRule(
        teamId.toString(),
        req.body,
        req.user?._id,
      );
      if (rule == null) return res.sendStatus(404);
      return res.json({ data: rule });
    } catch (e) {
      if (e instanceof DuplicateEnabledRuleError) {
        return res.status(409).json({
          message: 'This detection already has an enabled suppression rule',
        });
      }
      next(e);
    }
  },
);

router.patch(
  '/:id',
  processRequest({
    params: z.object({ id: objectIdSchema }),
    body: z.object({
      name: z.string().min(1).max(256).optional(),
      windowMinutes: windowMinutesSchema.optional(),
      enabled: z.boolean().optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) return res.sendStatus(403);
      const rule = await updateSuppressionRule(
        teamId.toString(),
        req.params.id,
        req.body,
      );
      if (rule == null) return res.sendStatus(404);
      return res.json({ data: rule });
    } catch (e) {
      if (e instanceof DuplicateEnabledRuleError) {
        return res.status(409).json({
          message: 'This detection already has an enabled suppression rule',
        });
      }
      next(e);
    }
  },
);

router.delete(
  '/:id',
  processRequest({ params: z.object({ id: objectIdSchema }) }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) return res.sendStatus(403);
      const deleted = await deleteSuppressionRule(
        teamId.toString(),
        req.params.id,
      );
      if (deleted == null) return res.sendStatus(404);
      return res.sendStatus(200);
    } catch (e) {
      next(e);
    }
  },
);

export default router;
