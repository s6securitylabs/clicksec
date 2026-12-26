import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { getPipeline } from '@/controllers/pipelines';
import { pinArchiveReplay } from '@/lake/archiveReplayPin';
import {
  listLifecycleOperations,
  requestLifecycleCancellation,
} from '@/lifecycle/pipelineLifecycleQueries';
import { parseLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';
import {
  createLifecycleOperation,
  getLifecycleOperation,
  PipelineLifecycleStoreError,
  serializeLifecycleOperation,
} from '@/lifecycle/pipelineLifecycleStore';
import { requestLostPipelineMemberReturn } from '@/lifecycle/pipelineLostMemberService';
import { productionReplayEnabled } from '@/lifecycle/productionReplayRuntime';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const router = express.Router({ mergeParams: true });
const ParamsSchema = z.object({ id: z.string().min(1) }).strict();
const OperationParamsSchema = ParamsSchema.extend({
  operationId: z.string().min(1),
}).strict();
const EmptyQuerySchema = z.object({}).strict();
const CancelSchema = z
  .object({ reason: z.string().trim().min(1).max(512) })
  .strict();
const LostMemberSchema = z
  .object({
    member: z
      .object({ gatewayId: z.string().min(1), incarnation: z.string().min(1) })
      .strict(),
    reason: z.string().trim().min(1).max(512),
  })
  .strict();
const outcomes = getCounter('hyperdx.pipeline.lifecycle.operations', {
  description: 'Count of durable pipeline lifecycle operation API outcomes.',
});

const context = (req: express.Request) => {
  const { teamId, userId, email, lifecycleOperator } =
    getNonNullUserWithTeam(req);
  const result = {
    teamId: teamId.toString(),
    actor: { userId: userId.toString(), email },
    lifecycleOperator,
  };
  setBusinessContext({ ...result.actor, teamId: result.teamId });
  return result;
};

const requireLifecycleOperator = (
  lifecycleOperator: boolean,
  res: express.Response,
) => {
  if (lifecycleOperator) return true;
  outcomes.add(1, { outcome: 'operator-required' });
  res.status(403).json({
    message: 'Lifecycle operator authority is required',
    reason: 'lifecycle-operator-required',
  });
  return false;
};

const ownedPipeline = async (teamId: string, pipelineId: string) => {
  const pipeline = await getPipeline(teamId, pipelineId);
  if (pipeline == null) {
    throw new PipelineLifecycleStoreError(
      'Pipeline not found',
      'pipeline-not-found',
      404,
    );
  }
};

const sendStoreError = (
  error: unknown,
  res: express.Response,
): error is PipelineLifecycleStoreError => {
  if (!(error instanceof PipelineLifecycleStoreError)) return false;
  outcomes.add(1, { outcome: error.reason });
  res
    .status(error.status)
    .json({ message: error.message, reason: error.reason });
  return true;
};

const sendInputError = (
  error: unknown,
  res: express.Response,
): error is z.ZodError => {
  if (!(error instanceof z.ZodError)) return false;
  outcomes.add(1, { outcome: 'invalid' });
  res.status(400).json({ message: 'Invalid lifecycle operation request' });
  return true;
};

router.post(
  '/',
  validateRequest({ params: ParamsSchema, query: EmptyQuerySchema }),
  async (req, res, next) => {
    try {
      const { teamId, actor, lifecycleOperator } = context(req);
      if (!requireLifecycleOperator(lifecycleOperator, res)) return;
      await ownedPipeline(teamId, req.params.id);
      let request = parseLifecycleRequest(req.body);
      if (
        (request.kind === 'replay' || request.kind === 'restore') &&
        !productionReplayEnabled(request.horizon.profile)
      ) {
        throw new PipelineLifecycleStoreError(
          'Replay and restore are not configured for this deployment',
          'lifecycle-runtime-unavailable',
          409,
        );
      }
      if (
        request.kind === 'replay' &&
        request.horizon.profile === 'durable-long'
      )
        request = {
          ...request,
          horizon: await pinArchiveReplay(request.horizon),
        };
      const result = await createLifecycleOperation({
        teamId,
        pipelineId: req.params.id,
        actor,
        request,
      });
      outcomes.add(1, { outcome: result.created ? 'created' : 'repeated' });
      return res
        .status(result.created ? 201 : 200)
        .json(serializeLifecycleOperation(result.operation));
    } catch (error) {
      if (!sendStoreError(error, res) && !sendInputError(error, res)) {
        next(error);
      }
    }
  },
);

router.get(
  '/',
  validateRequest({ params: ParamsSchema, query: EmptyQuerySchema }),
  async (req, res, next) => {
    try {
      const { teamId } = context(req);
      await ownedPipeline(teamId, req.params.id);
      const operations = await listLifecycleOperations({
        teamId,
        pipelineId: req.params.id,
      });
      outcomes.add(1, { outcome: 'listed' });
      return res.json({
        operations: operations.map(serializeLifecycleOperation),
        nextCursor: null,
      });
    } catch (error) {
      if (!sendStoreError(error, res)) next(error);
    }
  },
);

router.post(
  '/:operationId/lost-members',
  validateRequest({
    params: OperationParamsSchema,
    query: EmptyQuerySchema,
    body: LostMemberSchema,
  }),
  async (req, res, next) => {
    try {
      const { teamId, actor, lifecycleOperator } = context(req);
      if (!requireLifecycleOperator(lifecycleOperator, res)) return;
      await ownedPipeline(teamId, req.params.id);
      const operation = await requestLostPipelineMemberReturn({
        teamId,
        pipelineId: req.params.id,
        operationId: req.params.operationId,
        actor,
        member: req.body.member,
        reason: req.body.reason,
      });
      if (operation == null) {
        return res
          .status(404)
          .json({ message: 'Lifecycle operation not found' });
      }
      outcomes.add(1, { outcome: 'lost-member-recorded' });
      return res.json(serializeLifecycleOperation(operation));
    } catch (error) {
      if (!sendStoreError(error, res) && !sendInputError(error, res)) {
        next(error);
      }
    }
  },
);

router.post(
  '/:operationId/cancel',
  validateRequest({
    params: OperationParamsSchema,
    query: EmptyQuerySchema,
    body: CancelSchema,
  }),
  async (req, res, next) => {
    try {
      const { teamId, actor, lifecycleOperator } = context(req);
      if (!requireLifecycleOperator(lifecycleOperator, res)) return;
      await ownedPipeline(teamId, req.params.id);
      const operation = await requestLifecycleCancellation({
        teamId,
        pipelineId: req.params.id,
        operationId: req.params.operationId,
        actor,
        reason: req.body.reason,
      });
      outcomes.add(1, { outcome: 'cancel-requested' });
      return res.status(202).json(serializeLifecycleOperation(operation));
    } catch (error) {
      if (!sendStoreError(error, res)) next(error);
    }
  },
);

router.get(
  '/:operationId',
  validateRequest({ params: OperationParamsSchema, query: EmptyQuerySchema }),
  async (req, res, next) => {
    try {
      const { teamId } = context(req);
      await ownedPipeline(teamId, req.params.id);
      const operation = await getLifecycleOperation({
        teamId,
        pipelineId: req.params.id,
        operationId: req.params.operationId,
      });
      if (operation == null) {
        return res
          .status(404)
          .json({ message: 'Lifecycle operation not found' });
      }
      outcomes.add(1, { outcome: 'read' });
      return res.json(serializeLifecycleOperation(operation));
    } catch (error) {
      if (!sendStoreError(error, res)) next(error);
    }
  },
);

export default router;
