import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  createPipeline,
  deletePipeline,
  getPipeline,
  listPipelineHistory,
  listPipelines,
  type PipelineResponse,
  rollbackPipeline,
  updatePipeline,
} from '@/controllers/pipelines';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

import pipelineBundlesRouter from './pipelineBundles';
import pipelineDeliveryRouter from './pipelineDelivery';
import pipelineDeliveryRepairsRouter from './pipelineDeliveryRepairs';
import pipelineFailureInventoryRouter from './pipelineFailureInventory';
import pipelineLakeRouter from './pipelineLake';
import pipelineLifecycleOperationsRouter from './pipelineLifecycleOperations';
import { sendDrainRequiredConflict } from './pipelineMutationHttp';
import pipelinePreviewRouter from './pipelinePreview';
import pipelineSecretsRouter from './pipelineSecrets';

const router = express.Router();
const EmptyQuerySchema = z.object({}).strict();
const IdParamsSchema = z.object({ id: z.string() }).strict();
const DeletePipelineSchema = z
  .object({
    expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    reason: z.string().min(1).max(512).optional(),
  })
  .strict();
const RollbackPipelineSchema = DeletePipelineSchema.extend({
  targetVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const pipelineMutationsCounter = getCounter('hyperdx.pipelines.mutations', {
  description:
    'Count of accepted pipeline mutations with bounded operation and destination-count labels.',
});

const requestContext = (req: express.Request) => {
  const { teamId, userId, email } = getNonNullUserWithTeam(req);
  setBusinessContext({
    teamId: teamId.toString(),
    userId: userId.toString(),
    email,
  });
  return {
    team: teamId.toString(),
    actor: { userId: userId.toString(), email },
  };
};

router.use('/secrets', pipelineSecretsRouter);
router.use('/bundles', pipelineBundlesRouter);
router.use('/:id/versions/:version/bundle', pipelineBundlesRouter);
router.use('/:id/preview', pipelinePreviewRouter);
router.use('/:id/delivery', pipelineDeliveryRouter);
router.use('/:id/delivery-repairs', pipelineDeliveryRepairsRouter);
router.use('/:id/delivery-failures', pipelineFailureInventoryRouter);
router.use('/:id/lake', pipelineLakeRouter);
router.use('/:id/lifecycle-operations', pipelineLifecycleOperationsRouter);

router.get(
  '/',
  validateRequest({ query: EmptyQuerySchema }),
  async (req, res: express.Response<PipelineResponse[]>, next) => {
    try {
      return res.json(await listPipelines(requestContext(req).team));
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/',
  validateRequest({ query: EmptyQuerySchema }),
  async (req, res: express.Response<PipelineResponse>, next) => {
    try {
      const { team, actor } = requestContext(req);
      const pipeline = await createPipeline(team, req.body, actor);
      pipelineMutationsCounter.add(1, {
        operation: 'create',
        destination_count: pipeline.destinations.length,
      });
      return res.status(201).json(pipeline);
    } catch (error) {
      next(error);
    }
  },
);

router.get(
  '/:id',
  validateRequest({ params: IdParamsSchema, query: EmptyQuerySchema }),
  async (
    req,
    res: express.Response<PipelineResponse | { message: string }>,
    next,
  ) => {
    try {
      const pipeline = await getPipeline(
        requestContext(req).team,
        req.params.id,
      );
      if (!pipeline) {
        return res.status(404).json({ message: 'Pipeline not found' });
      }
      return res.json(pipeline);
    } catch (error) {
      next(error);
    }
  },
);

router.put(
  '/:id',
  validateRequest({ params: IdParamsSchema, query: EmptyQuerySchema }),
  async (
    req,
    res: express.Response<PipelineResponse | { message: string }>,
    next,
  ) => {
    try {
      const { team, actor } = requestContext(req);
      const pipeline = await updatePipeline(
        team,
        req.params.id,
        req.body,
        actor,
      );
      if (!pipeline) {
        return res.status(404).json({ message: 'Pipeline not found' });
      }
      pipelineMutationsCounter.add(1, {
        operation: 'update',
        destination_count: pipeline.destinations.length,
      });
      return res.json(pipeline);
    } catch (error) {
      if (sendDrainRequiredConflict(error, res)) return;
      next(error);
    }
  },
);

router.delete(
  '/:id',
  validateRequest({
    params: IdParamsSchema,
    query: EmptyQuerySchema,
    body: DeletePipelineSchema,
  }),
  async (req, res, next) => {
    try {
      const { team, actor } = requestContext(req);
      const deleted = await deletePipeline(
        team,
        req.params.id,
        req.body.expectedVersion,
        actor,
        req.body.reason,
      );
      if (!deleted) {
        return res.status(404).json({ message: 'Pipeline not found' });
      }
      pipelineMutationsCounter.add(1, {
        operation: 'delete',
        destination_count: 0,
      });
      return res.sendStatus(204);
    } catch (error) {
      if (sendDrainRequiredConflict(error, res)) return;
      next(error);
    }
  },
);

router.get(
  '/:id/versions',
  validateRequest({ params: IdParamsSchema, query: EmptyQuerySchema }),
  async (req, res, next) => {
    try {
      const history = await listPipelineHistory(
        requestContext(req).team,
        req.params.id,
      );
      if (history == null) {
        return res.status(404).json({ message: 'Pipeline not found' });
      }
      return res.json(history);
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/:id/rollbacks',
  validateRequest({
    params: IdParamsSchema,
    query: EmptyQuerySchema,
    body: RollbackPipelineSchema,
  }),
  async (req, res, next) => {
    try {
      const { team, actor } = requestContext(req);
      const pipeline = await rollbackPipeline(
        team,
        req.params.id,
        req.body,
        actor,
      );
      if (pipeline == null) {
        return res.status(404).json({ message: 'Pipeline not found' });
      }
      pipelineMutationsCounter.add(1, {
        operation: 'rollback',
        destination_count: pipeline.destinations.length,
      });
      return res.json(pipeline);
    } catch (error) {
      if (sendDrainRequiredConflict(error, res)) return;
      next(error);
    }
  },
);

export default router;
