import express from 'express';
import { z } from 'zod';
import { processRequest, validateRequest } from 'zod-express-middleware';

import { CASE_MODE } from '@/config';
import {
  createCase,
  deleteCase,
  getCase,
  listCases,
  updateCase,
} from '@/controllers/case';
import { makeCaseEvidenceResolver } from '@/controllers/caseArchiveEvidenceResolver';
import { makeClickHouseEvidenceResolver } from '@/controllers/caseEvidenceResolver';
import { caseRequestMetrics } from '@/controllers/caseRequestMetrics';
import {
  buildCaseTimeline,
  type EvidenceResolver,
  exportCaseTimeline,
  extractEntities,
} from '@/controllers/caseTimeline';
import { CaseStatus } from '@/models/case';
import { objectIdSchema } from '@/utils/zod';

import { makeCaseEvidenceRouter } from './caseEvidenceRoutes';
import caseFindingsRouter from './caseFindings';

const router = express.Router();
router.use(caseRequestMetrics);
router.use('/:id/findings', caseFindingsRouter);

/**
 * Build the evidence resolver for one request, bound to the caller's team.
 *
 * Per-request and per-team on purpose. A process-global resolver could not be
 * wired safely, because resolution needs the team to scope its source lookups
 * and evidence references carry none (P9-MED-03).
 *
 * `setEvidenceResolverFactory` exists only so tests can substitute a resolver;
 * it still receives the team, so a test cannot accidentally model a
 * team-agnostic resolver that production would never use.
 */
let evidenceResolverFactory: (team: string) => EvidenceResolver =
  CASE_MODE === 'hot-evidence'
    ? makeClickHouseEvidenceResolver
    : makeCaseEvidenceResolver;

router.use(
  '/:id/evidence',
  makeCaseEvidenceRouter(team => evidenceResolverFactory(team)),
);

export const setEvidenceResolverFactory = (
  factory: (team: string) => EvidenceResolver,
) => {
  evidenceResolverFactory = factory;
};

/** Restore the real ClickHouse-backed resolver. */
export const resetEvidenceResolverFactory = () => {
  evidenceResolverFactory =
    CASE_MODE === 'hot-evidence'
      ? makeClickHouseEvidenceResolver
      : makeCaseEvidenceResolver;
};

const caseBody = z
  .object({
    name: z.string().min(1).max(512),
    summary: z.string().max(8192).nullish(),
    status: z.nativeEnum(CaseStatus).optional(),
  })
  .strict();

router.get('/', async (req, res, next) => {
  try {
    const teamId = req.user?.team;
    if (teamId == null) return res.sendStatus(403);
    return res.json({ data: await listCases(teamId.toString()) });
  } catch (e) {
    next(e);
  }
});

router.post('/', processRequest({ body: caseBody }), async (req, res, next) => {
  try {
    const teamId = req.user?.team;
    if (teamId == null) return res.sendStatus(403);
    const created = await createCase(
      teamId.toString(),
      req.body,
      req.user?._id,
    );
    return res.json({ data: created });
  } catch (e) {
    next(e);
  }
});

router.get(
  '/:id',
  validateRequest({ params: z.object({ id: objectIdSchema }) }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) return res.sendStatus(403);
      const found = await getCase(teamId.toString(), req.params.id);
      if (found == null) return res.sendStatus(404);
      return res.json({ data: found });
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  '/:id',
  processRequest({
    params: z.object({ id: objectIdSchema }),
    body: caseBody.partial(),
  }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) return res.sendStatus(403);
      const updated = await updateCase(
        teamId.toString(),
        req.params.id,
        req.body,
      );
      if (updated == null) return res.sendStatus(404);
      return res.json({ data: updated });
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  '/:id',
  validateRequest({ params: z.object({ id: objectIdSchema }) }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) return res.sendStatus(403);
      const deleted = await deleteCase(teamId.toString(), req.params.id);
      if (deleted == null) return res.sendStatus(404);
      return res.sendStatus(200);
    } catch (e) {
      next(e);
    }
  },
);

router.get(
  '/:id/timeline',
  processRequest({
    params: z.object({ id: objectIdSchema }),
    query: z.object({ entityFields: z.string().optional() }),
  }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) return res.sendStatus(403);
      const found = await getCase(teamId.toString(), req.params.id);
      if (found == null) return res.sendStatus(404);
      if (
        CASE_MODE === 'hot-evidence' &&
        found.evidence.some(ref => ref.archive)
      )
        return res.status(404).json({
          message: 'Archive evidence is unavailable in this installation',
        });
      const timeline = await buildCaseTimeline(
        found,
        evidenceResolverFactory(teamId.toString()),
      );
      const fields = (req.query.entityFields ?? '')
        .split(',')
        .map(f => f.trim())
        .filter(Boolean);
      return res.json({
        data: {
          ...timeline,
          entities: fields.length > 0 ? extractEntities(timeline, fields) : {},
        },
      });
    } catch (e) {
      next(e);
    }
  },
);

router.get(
  '/:id/export',
  validateRequest({ params: z.object({ id: objectIdSchema }) }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) return res.sendStatus(403);
      const found = await getCase(teamId.toString(), req.params.id);
      if (found == null) return res.sendStatus(404);
      if (
        CASE_MODE === 'hot-evidence' &&
        found.evidence.some(ref => ref.archive)
      )
        return res.status(404).json({
          message: 'Archive evidence is unavailable in this installation',
        });
      const timeline = await buildCaseTimeline(
        found,
        evidenceResolverFactory(teamId.toString()),
      );
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="clicksec-case-${req.params.id}.json"`,
      );
      return res.json({ data: exportCaseTimeline(found, timeline) });
    } catch (e) {
      next(e);
    }
  },
);

export default router;
