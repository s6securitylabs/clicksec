import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { getPipeline } from '@/controllers/pipelines';
import { authorizeLakeRead } from '@/lake/accessPolicy';
import {
  ArchiveQueryRequestSchema,
  buildArchiveQuery,
} from '@/lake/archiveQuery';
import {
  type LakeStatusInput,
  type LakeStatusResult,
  projectLakeStatus,
} from '@/lake/lakeStatus';
import { getProductionLakeReaders } from '@/lake/productionLakeReader';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

import archiveExportsRouter from './pipelineArchiveExports';

const router = express.Router({ mergeParams: true });
router.use('/exports', archiveExportsRouter);
const ParamsSchema = z.object({ id: z.string().min(1) }).strict();
const EmptyQuerySchema = z.object({}).strict();

export type LakeArchiveReadResult = Readonly<{
  status: 'available' | 'unknown' | 'stale' | 'partial' | 'error';
  freshness: 'fresh' | 'stale' | 'unknown';
  observedAt?: string;
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
}>;

export type LakeArchiveReader = Readonly<{
  read(
    input: Readonly<{
      owner: { teamId: string; pipelineId: string };
      query: ReturnType<typeof buildArchiveQuery>;
    }>,
  ): Promise<LakeArchiveReadResult>;
}>;

const productionReader: LakeArchiveReader = {
  read: input => getProductionLakeReaders().archive.read(input),
};
let archiveReader: LakeArchiveReader = productionReader;

export type LakeStatusReader = Readonly<{
  read(
    owner: Readonly<{ teamId: string; pipelineId: string }>,
  ): Promise<LakeStatusInput>;
}>;

const productionStatusReader: LakeStatusReader = {
  read: owner => getProductionLakeReaders().status.read(owner),
};
let statusReader: LakeStatusReader = productionStatusReader;

export function setLakeArchiveReaderForTests(reader?: LakeArchiveReader): void {
  if (process.env.NODE_ENV !== 'test' && reader != null) {
    throw new Error('test lake reader injection is unavailable');
  }
  archiveReader = reader ?? productionReader;
}

export function setLakeStatusReaderForTests(reader?: LakeStatusReader): void {
  if (process.env.NODE_ENV !== 'test' && reader != null) {
    throw new Error('test lake status reader injection is unavailable');
  }
  statusReader = reader ?? productionStatusReader;
}

const outcomes = getCounter('hyperdx.lake.archive.reads', {
  description: 'Count of bounded archive read outcomes by state.',
});

const statusOutcomes = getCounter('hyperdx.lake.status.reads', {
  description: 'Count of bounded lake status outcomes by state.',
});

router.get(
  '/status',
  validateRequest({ params: ParamsSchema, query: EmptyQuerySchema }),
  async (
    req,
    res: express.Response<LakeStatusResult | { message: string }>,
    next,
  ) => {
    try {
      const { teamId, userId, email } = getNonNullUserWithTeam(req);
      const team = teamId.toString();
      const user = userId.toString();
      setBusinessContext({ teamId: team, userId: user, email });

      const pipeline = await getPipeline(team, req.params.id);
      if (pipeline == null) {
        return res.status(404).json({ message: 'Pipeline not found' });
      }

      const input = await authorizeLakeRead(
        {
          authenticatedTeamId: team,
          requestedTeamId: team,
          userId: user,
        },
        () => statusReader.read({ teamId: team, pipelineId: req.params.id }),
      );
      const result = projectLakeStatus(input);
      statusOutcomes.add(1, { outcome: result.status });
      return res.json(result);
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/query',
  validateRequest({
    params: ParamsSchema,
    query: EmptyQuerySchema,
    body: ArchiveQueryRequestSchema,
  }),
  async (
    req,
    res: express.Response<LakeArchiveReadResult | { message: string }>,
    next,
  ) => {
    try {
      const { teamId, userId, email } = getNonNullUserWithTeam(req);
      const team = teamId.toString();
      const user = userId.toString();
      setBusinessContext({ teamId: team, userId: user, email });

      // Team-scoped persistence lookup happens before capability resolution or
      // archive-reader invocation, so a foreign ID is an ordinary 404.
      const pipeline = await getPipeline(team, req.params.id);
      if (pipeline == null) {
        return res.status(404).json({ message: 'Pipeline not found' });
      }

      const result = await authorizeLakeRead(
        {
          authenticatedTeamId: team,
          requestedTeamId: team,
          userId: user,
        },
        () =>
          archiveReader.read({
            owner: { teamId: team, pipelineId: req.params.id },
            query: buildArchiveQuery(
              { teamId: team, pipelineId: req.params.id },
              req.body,
            ),
          }),
      );
      outcomes.add(1, { outcome: result.status });
      return res.json(result);
    } catch (error) {
      next(error);
    }
  },
);

export default router;
