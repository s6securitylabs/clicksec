import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { getPipeline } from '@/controllers/pipelines';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import {
  InventoryError,
  InventoryPageRequestSchema,
} from '@/opamp/services/failureInventoryRequest';
import {
  cancelFailureInventory,
  getFailureInventory,
  requestFailureInventory,
} from '@/opamp/services/failureInventoryService';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const router = express.Router({ mergeParams: true });
const ParamsSchema = z
  .object({ id: z.string().regex(/^[a-f0-9]{24}$/) })
  .strict();
const RequestParamsSchema = ParamsSchema.extend({
  requestId: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const EmptySchema = z.object({}).strict();
const CancelSchema = z
  .object({ reason: z.string().trim().min(1).max(512) })
  .strict();
const outcomes = getCounter('hyperdx.pipeline.failure_inventory', {
  description:
    'Count of authenticated pipeline failure inventory API outcomes.',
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
  if ((await getPipeline(teamId, pipelineId)) == null)
    throw new InventoryError('Pipeline not found', 'pipeline-not-found', 404);
};

const sendError = (
  error: unknown,
  res: express.Response,
  next: express.NextFunction,
) => {
  if (error instanceof InventoryError) {
    outcomes.add(1, { outcome: error.reason });
    res
      .status(error.status)
      .json({ message: error.message, reason: error.reason });
  } else if (error instanceof z.ZodError) {
    outcomes.add(1, { outcome: 'invalid' });
    res.status(400).json({
      message: 'Invalid failure inventory request',
      reason: 'inventory-invalid',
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
      const result = await requestFailureInventory({
        teamId: context.teamId,
        pipelineId: req.params.id,
        actorUserId: context.actorUserId,
        request: InventoryPageRequestSchema.parse(req.body),
      });
      outcomes.add(1, { outcome: result.created ? 'created' : 'repeated' });
      res.status(result.created ? 201 : 200).json(result.page);
    } catch (error) {
      sendError(error, res, next);
    }
  },
);

router.get(
  '/:requestId',
  validateRequest({
    params: RequestParamsSchema,
    query: EmptySchema,
    body: EmptySchema,
  }),
  async (req, res, next) => {
    try {
      const context = operatorContext(req, res);
      if (context == null) return;
      await ownedPipeline(context.teamId, req.params.id);
      const page = await getFailureInventory(
        context.teamId,
        req.params.id,
        req.params.requestId,
      );
      outcomes.add(1, { outcome: 'read' });
      res.json(page);
    } catch (error) {
      sendError(error, res, next);
    }
  },
);

router.post(
  '/:requestId/cancel',
  validateRequest({ params: RequestParamsSchema, query: EmptySchema }),
  async (req, res, next) => {
    try {
      const context = operatorContext(req, res);
      if (context == null) return;
      await ownedPipeline(context.teamId, req.params.id);
      const body = CancelSchema.parse(req.body);
      const page = await cancelFailureInventory({
        teamId: context.teamId,
        pipelineId: req.params.id,
        requestId: req.params.requestId,
        actorUserId: context.actorUserId,
        reason: body.reason,
      });
      outcomes.add(1, { outcome: 'cancelled' });
      res.json(page);
    } catch (error) {
      sendError(error, res, next);
    }
  },
);

export default router;
