import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { getPipeline } from '@/controllers/pipelines';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { readPipelineDeliveryStatus } from '@/pipelines/deliveryStatusService';
import type { PipelineDeliveryStatus } from '@/pipelines/deliveryStatusTypes';
import { setBusinessContext } from '@/utils/instrumentation';

const router = express.Router({ mergeParams: true });
const EmptyObjectSchema = z.object({}).strict();
const ParamsSchema = z.object({ id: z.string() }).strict();

router.get(
  '/',
  validateRequest({
    params: ParamsSchema,
    query: EmptyObjectSchema,
    body: EmptyObjectSchema,
  }),
  async (
    req,
    res: express.Response<PipelineDeliveryStatus | { message: string }>,
    next,
  ) => {
    try {
      const { teamId, userId, email } = getNonNullUserWithTeam(req);
      const team = teamId.toString();
      setBusinessContext({
        teamId: team,
        userId: userId.toString(),
        email,
      });
      const pipeline = await getPipeline(team, req.params.id);
      if (pipeline == null) {
        return res.status(404).json({ message: 'Pipeline not found' });
      }
      return res.json(await readPipelineDeliveryStatus(team, pipeline));
    } catch (error) {
      next(error);
    }
  },
);

export default router;
