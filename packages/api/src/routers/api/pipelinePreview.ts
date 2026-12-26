import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  type PipelinePreviewResponse,
  previewPipeline,
} from '@/controllers/pipelinePreview';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { PipelinePreviewError } from '@/pipelines/errors';
import {
  type PreviewFailureResponse,
  previewFailureResponse,
} from '@/pipelines/previewDiagnostics';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

const router = express.Router({ mergeParams: true });
const EmptyQuerySchema = z.object({}).strict();
const IdParamsSchema = z.object({ id: z.string() }).strict();
const previewOutcomes = getCounter('hyperdx.pipeline_previews.outcomes', {
  description: 'Count of pipeline preview outcomes.',
});

router.post(
  '/',
  validateRequest({ params: IdParamsSchema, query: EmptyQuerySchema }),
  async (
    req,
    res: express.Response<
      PipelinePreviewResponse | PreviewFailureResponse | { message: string }
    >,
    next,
  ) => {
    const { teamId, userId } = getNonNullUserWithTeam(req);
    setBusinessContext({
      teamId: teamId.toString(),
      userId: userId.toString(),
    });
    try {
      const preview = await withSpan('pipelines.preview', span => {
        span.setAttribute('hyperdx.pipeline.id', req.params.id);
        return previewPipeline(teamId.toString(), req.params.id, req.body);
      });
      if (preview == null) {
        previewOutcomes.add(1, { outcome: 'not_found' });
        return res.status(404).json({ message: 'Pipeline not found' });
      }
      previewOutcomes.add(1, { outcome: 'success' });
      return res.json(preview);
    } catch (error) {
      previewOutcomes.add(1, { outcome: 'failure' });
      if (error instanceof PipelinePreviewError) {
        return res.status(error.statusCode).json(previewFailureResponse(error));
      }
      next(error);
    }
  },
);

export default router;
