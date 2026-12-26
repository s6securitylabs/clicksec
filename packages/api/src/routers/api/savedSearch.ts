import { SplExecutionRequestSchema } from '@hyperdx/common-utils/dist/splExecution';
import { SavedSearchSchema } from '@hyperdx/common-utils/dist/types';
import express from 'express';
import _ from 'lodash';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  createSavedSearch,
  deleteSavedSearch,
  getSavedSearch,
  getSavedSearches,
  updateSavedSearch,
} from '@/controllers/savedSearch';
import {
  inspectSpl,
  loadSavedSpl,
  revalidateSpl,
  splErrorResponse,
  validateSplInspection,
} from '@/controllers/splExecution';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { dropEmptyObjects } from '@/utils/emptyObjects';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const { teamId } = getNonNullUserWithTeam(req);

    const savedSearches = await getSavedSearches(teamId.toString());

    return res.json(savedSearches);
  } catch (e) {
    next(e);
  }
});

router.get(
  '/:id',
  validateRequest({ params: z.object({ id: objectIdSchema }) }),
  async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const saved = await getSavedSearch(
        getNonNullUserWithTeam(req).teamId.toString(),
        req.params.id,
      );
      if (!saved)
        return res.status(404).json({ message: 'Saved search not found' });
      return res.json(dropEmptyObjects(saved));
    } catch (error) {
      next(error);
    }
  },
);

router.get(
  '/:id/spl-preview',
  validateRequest({
    params: z.object({ id: objectIdSchema }),
    query: z.object({}).strict(),
  }),
  async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const team = getNonNullUserWithTeam(req).teamId.toString();
      const provenance = await loadSavedSpl(team, req.params.id);
      const preview = await revalidateSpl(team, provenance);
      res.json(inspectSpl(req, preview, req.params.id));
    } catch (error) {
      splErrorResponse(error, res, next);
    }
  },
);

router.post(
  '/spl',
  validateRequest({
    body: SplExecutionRequestSchema.extend({
      name: z.string().trim().min(1).max(256),
      tags: z.array(z.string().max(128)).max(20),
    }).strict(),
    query: z.object({}).strict(),
  }),
  async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);
      const preview = await validateSplInspection(req, req.body);
      const savedSearch = await createSavedSearch(
        teamId.toString(),
        {
          name: req.body.name,
          tags: req.body.tags,
          source: preview.sourceId,
          select: '',
          where: '0',
          whereLanguage: 'sql',
          spl: preview.provenance,
        },
        userId.toString(),
      );
      res.json(dropEmptyObjects(savedSearch));
    } catch (error) {
      splErrorResponse(error, res, next);
    }
  },
);

router.post(
  '/',
  validateRequest({
    body: SavedSearchSchema.omit({ id: true }).extend({
      spl: z.never().optional(),
      name: z.string().trim().min(1),
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);

      const savedSearch = await createSavedSearch(
        teamId.toString(),
        req.body,
        userId?.toString(),
      );

      return res.json(dropEmptyObjects(savedSearch));
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  '/:id',
  validateRequest({
    body: SavedSearchSchema.partial().extend({
      name: z.string().trim().min(1).optional(),
    }),
    params: z.object({
      id: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);

      const savedSearch = await getSavedSearch(
        teamId.toString(),
        req.params.id,
      );

      if (!savedSearch) {
        res.status(404).send('Saved search not found');
        return;
      }

      const updates = _.omitBy(req.body, _.isNil);

      const updatedSavedSearch = await updateSavedSearch(
        teamId.toString(),
        req.params.id,
        {
          ...dropEmptyObjects(savedSearch),
          source: savedSearch.source.toString(),
          ...updates,
        },
        userId?.toString(),
      );

      if (!updatedSavedSearch) {
        res.status(404).send('Saved search not found');
        return;
      }

      return res.json(dropEmptyObjects(updatedSavedSearch));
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
      const { teamId } = getNonNullUserWithTeam(req);

      await deleteSavedSearch(
        teamId.toString(),
        req.params.id,
        req.user?._id?.toString(),
      );

      return res.status(204).send();
    } catch (e) {
      next(e);
    }
  },
);

export default router;
