import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  createPipelineSecret,
  deletePipelineSecret,
  listPipelineSecrets,
  type PipelineSecretResponse,
  replacePipelineSecret,
} from '@/controllers/pipelineSecrets';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const router = express.Router();
const EmptyQuerySchema = z.object({}).strict();
const IdParamsSchema = z.object({ id: z.string() }).strict();
const mutations = getCounter('hyperdx.pipeline_secrets.mutations', {
  description: 'Count of managed pipeline-secret mutation outcomes.',
});

const requestTeam = (req: express.Request): string => {
  const { teamId, userId } = getNonNullUserWithTeam(req);
  setBusinessContext({
    teamId: teamId.toString(),
    userId: userId.toString(),
  });
  return teamId.toString();
};

router.get(
  '/',
  validateRequest({ query: EmptyQuerySchema }),
  async (req, res: express.Response<PipelineSecretResponse[]>, next) => {
    try {
      return res.json(await listPipelineSecrets(requestTeam(req)));
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/',
  validateRequest({ query: EmptyQuerySchema }),
  async (req, res: express.Response<PipelineSecretResponse>, next) => {
    try {
      const secret = await createPipelineSecret(requestTeam(req), req.body);
      mutations.add(1, { operation: 'create', outcome: 'success' });
      return res.status(201).json(secret);
    } catch (error) {
      mutations.add(1, { operation: 'create', outcome: 'failure' });
      next(error);
    }
  },
);

router.put(
  '/:id',
  validateRequest({ params: IdParamsSchema, query: EmptyQuerySchema }),
  async (
    req,
    res: express.Response<PipelineSecretResponse | { message: string }>,
    next,
  ) => {
    try {
      const secret = await replacePipelineSecret(
        requestTeam(req),
        req.params.id,
        req.body,
      );
      if (!secret) {
        return res.status(404).json({ message: 'Pipeline secret not found' });
      }
      mutations.add(1, { operation: 'replace', outcome: 'success' });
      return res.json(secret);
    } catch (error) {
      mutations.add(1, { operation: 'replace', outcome: 'failure' });
      next(error);
    }
  },
);

router.delete(
  '/:id',
  validateRequest({ params: IdParamsSchema, query: EmptyQuerySchema }),
  async (req, res, next) => {
    try {
      const deleted = await deletePipelineSecret(
        requestTeam(req),
        req.params.id,
      );
      if (!deleted) {
        return res.status(404).json({ message: 'Pipeline secret not found' });
      }
      mutations.add(1, { operation: 'delete', outcome: 'success' });
      return res.sendStatus(204);
    } catch (error) {
      mutations.add(1, { operation: 'delete', outcome: 'failure' });
      next(error);
    }
  },
);

export default router;
