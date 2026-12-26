import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { getPipeline } from '@/controllers/pipelines';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import {
  RedriveError,
  RedriveRequestSchema,
} from '@/opamp/services/redriveRequest';
import {
  cancelRedrive,
  createRedrive,
  getRedrive,
} from '@/opamp/services/redriveService';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const router = express.Router({ mergeParams: true });
const ParamsSchema = z
  .object({ id: z.string().regex(/^[a-f0-9]{24}$/) })
  .strict();
const CommandParamsSchema = ParamsSchema.extend({
  commandId: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const EmptySchema = z.object({}).strict();
const CancelSchema = z
  .object({ reason: z.string().trim().min(1).max(512) })
  .strict();
const outcomes = getCounter('hyperdx.pipeline.delivery_repairs', {
  description: 'Count of authenticated pipeline delivery repair API outcomes.',
});

const operatorContext = (req: express.Request, res: express.Response) => {
  const { teamId, userId, email, lifecycleOperator } =
    getNonNullUserWithTeam(req);
  const context = {
    teamId: teamId.toString(),
    actorUserId: userId.toString(),
    email,
  };
  setBusinessContext({
    teamId: context.teamId,
    userId: context.actorUserId,
    email,
  });
  if (!lifecycleOperator) {
    outcomes.add(1, { outcome: 'operator_required' });
    res.status(403).json({
      message: 'Lifecycle operator authority is required',
      reason: 'lifecycle-operator-required',
    });
    return undefined;
  }
  return context;
};

const ownedPipeline = async (teamId: string, pipelineId: string) => {
  if ((await getPipeline(teamId, pipelineId)) == null) {
    throw new RedriveError('Pipeline not found', 'pipeline-not-found', 404);
  }
};

const sendError = (
  error: unknown,
  res: express.Response,
  next: express.NextFunction,
) => {
  if (error instanceof RedriveError) {
    outcomes.add(1, { outcome: error.reason });
    res
      .status(error.status)
      .json({ message: error.message, reason: error.reason });
  } else if (error instanceof z.ZodError) {
    outcomes.add(1, { outcome: 'invalid' });
    res.status(400).json({
      message: 'Invalid delivery repair request',
      reason: 'redrive-invalid',
    });
  } else next(error);
};

router.post(
  '/',
  validateRequest({ params: ParamsSchema, query: EmptySchema }),
  async (req, res, next) => {
    try {
      const context = operatorContext(req, res);
      if (context == null) return;
      await ownedPipeline(context.teamId, req.params.id);
      const result = await createRedrive({
        teamId: context.teamId,
        pipelineId: req.params.id,
        actorUserId: context.actorUserId,
        request: RedriveRequestSchema.parse(req.body),
      });
      outcomes.add(1, { outcome: result.created ? 'created' : 'repeated' });
      res.status(result.created ? 201 : 200).json(result.repair);
    } catch (error) {
      sendError(error, res, next);
    }
  },
);

router.get(
  '/:commandId',
  validateRequest({
    params: CommandParamsSchema,
    query: EmptySchema,
    body: EmptySchema,
  }),
  async (req, res, next) => {
    try {
      const context = operatorContext(req, res);
      if (context == null) return;
      await ownedPipeline(context.teamId, req.params.id);
      const repair = await getRedrive(
        context.teamId,
        req.params.id,
        req.params.commandId,
      );
      outcomes.add(1, { outcome: 'read' });
      res.json(repair);
    } catch (error) {
      sendError(error, res, next);
    }
  },
);

router.post(
  '/:commandId/cancel',
  validateRequest({ params: CommandParamsSchema, query: EmptySchema }),
  async (req, res, next) => {
    try {
      const context = operatorContext(req, res);
      if (context == null) return;
      await ownedPipeline(context.teamId, req.params.id);
      const body = CancelSchema.parse(req.body);
      const repair = await cancelRedrive({
        teamId: context.teamId,
        pipelineId: req.params.id,
        commandId: req.params.commandId,
        actorUserId: context.actorUserId,
        reason: body.reason,
      });
      outcomes.add(1, { outcome: 'cancelled' });
      res.json(repair);
    } catch (error) {
      sendError(error, res, next);
    }
  },
);

export default router;
