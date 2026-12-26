import {
  validateDashboardFilterModes,
  validateDashboardFilterVariableNames,
} from '@hyperdx/common-utils/dist/dashboardValidation';
import {
  DashboardWithoutIdSchema,
  PresetDashboard,
  PresetDashboardFilterSchema,
  resolveChartPaletteToken,
  walkRawDashboardTileColors,
} from '@hyperdx/common-utils/dist/types';
import express from 'express';
import _ from 'lodash';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  createDashboard,
  DashboardNotFoundError,
  DashboardRevisionConflictError,
  deleteDashboard,
  getDashboard,
  getDashboards,
  updateDashboard,
} from '@/controllers/dashboard';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { teamIdOf } from '@/storage/core';
import {
  createPresetFilter,
  deletePresetFilter,
  listPresetFilters,
  updatePresetFilter,
} from '@/storage/dashboards';
import { objectIdSchema } from '@/utils/zod';

// create routes that will get and update dashboards
const router = express.Router();

/**
 * Additional filter validation (uniqueness, at least one mode enabled).
 */
const addFilterIssues = (
  data: {
    filters?: {
      name: string;
      variableName?: string;
      isBroadcastEnabled?: boolean;
      isVariableEnabled?: boolean;
    }[];
  },
  ctx: z.RefinementCtx,
) => {
  validateDashboardFilterVariableNames(data.filters ?? [], ctx);
  validateDashboardFilterModes(data.filters ?? [], ctx);
};

/**
 * Heal legacy `chart-1`..`chart-10` tile colors from #2265 on the request
 * body *before* `validateRequest` runs `ChartPaletteTokenSchema`. Keeps the
 * schema strict (so `z.input` == `z.output` and `req.body` infers cleanly)
 * while still accepting payloads from any non-React HTTP client whose
 * stored values haven't yet been healed by the app-side normalizer
 * (`normalizeDashboardTileColors` in `packages/app/src/dashboard.ts`).
 *
 * This is a one-release deprecation shim — once stored data has converged
 * on the hue-named tokens, it can be removed in favor of straight-strict
 * validation. The actual walk delegates to `walkRawDashboardTileColors`
 * in common-utils so this middleware, the app-side normalizer, the JSON
 * import path, and the provisioner all share the same per-tile traversal.
 */
const migrateLegacyDashboardTileColors: express.RequestHandler = (
  req,
  _res,
  next,
) => {
  req.body = walkRawDashboardTileColors(req.body, current => {
    const resolved = resolveChartPaletteToken(current);
    return resolved ?? current;
  });
  next();
};

router.get('/', async (req, res, next) => {
  try {
    const { teamId } = getNonNullUserWithTeam(req);

    const dashboards = await getDashboards(teamId);

    return res.json(dashboards);
  } catch (e) {
    next(e);
  }
});

router.post(
  '/',
  migrateLegacyDashboardTileColors,
  validateRequest({
    body: DashboardWithoutIdSchema.superRefine(addFilterIssues),
  }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);

      // Parse to strip server-owned fields, including `provisioned`, which
      // hands the dashboard to the provisioner's name-keyed upsert.
      // validateRequest validates without replacing req.body.
      const dashboard = DashboardWithoutIdSchema.parse(req.body);

      const newDashboard = await createDashboard(teamId, dashboard, userId);

      // Return the same populated authors and persisted alert state as reads,
      // so clients can publish this saved response without another list fetch.
      const savedDashboard = await getDashboard(
        newDashboard._id.toString(),
        teamId,
      );
      if (savedDashboard == null) return res.sendStatus(404);
      res.json(savedDashboard);
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  '/:id',
  migrateLegacyDashboardTileColors,
  validateRequest({
    params: z.object({
      id: objectIdSchema,
    }),
    body: DashboardWithoutIdSchema.partial()
      .extend({ expectedRevision: z.number().int().nonnegative().optional() })
      .superRefine(addFilterIssues),
  }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);
      const { id: dashboardId } = req.params;

      // Parse to strip server-owned metadata as validateRequest does not
      // replace req.body. Keep null (which signals field removal).
      const updates = _.omitBy(
        DashboardWithoutIdSchema.partial().parse(req.body),
        _.isUndefined,
      );

      const updatedDashboard = await updateDashboard(
        dashboardId,
        teamId,
        updates,
        userId,
        req.body.expectedRevision,
      );

      const savedDashboard = await getDashboard(
        updatedDashboard._id.toString(),
        teamId,
      );
      if (savedDashboard == null) return res.sendStatus(404);
      res.json(savedDashboard);
    } catch (e) {
      if (e instanceof DashboardNotFoundError) return res.sendStatus(404);
      if (e instanceof DashboardRevisionConflictError) {
        return res.status(409).json({ error: e.message });
      }
      next(e);
    }
  },
);

router.delete(
  '/:id',
  validateRequest({
    params: z.object({ id: objectIdSchema }),
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      const { id: dashboardId } = req.params;

      await deleteDashboard(dashboardId, teamId, req.user?._id?.toString());

      res.sendStatus(204);
    } catch (e) {
      next(e);
    }
  },
);

router.get(
  '/preset/:presetDashboard/filters',
  validateRequest({
    params: z.object({
      presetDashboard: z.nativeEnum(PresetDashboard),
    }),
    query: z.object({
      sourceId: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      const { presetDashboard } = req.params;
      const { sourceId } = req.query;

      const filters = await listPresetFilters(
        teamIdOf(teamId),
        sourceId,
        presetDashboard,
      );

      return res.json(filters);
    } catch (e) {
      next(e);
    }
  },
);

router.put(
  '/preset/:presetDashboard/filter',
  validateRequest({
    body: z.object({
      filter: PresetDashboardFilterSchema,
    }),
    params: z.object({
      presetDashboard: z.nativeEnum(PresetDashboard),
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      const { filter } = req.body;

      if (filter.presetDashboard !== req.params.presetDashboard) {
        return res
          .status(400)
          .json({ error: 'Preset dashboard in body and params do not match' });
      }

      const updatedPresetDashboardFilter = await updatePresetFilter(
        teamIdOf(teamId),
        filter,
      );

      if (!updatedPresetDashboardFilter) {
        return res.status(404).send();
      }

      return res.json(updatedPresetDashboardFilter);
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  '/preset/:presetDashboard/filter',
  validateRequest({
    body: z.object({
      filter: PresetDashboardFilterSchema,
    }),
    params: z.object({
      presetDashboard: z.nativeEnum(PresetDashboard),
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      const { filter } = req.body;

      if (filter.presetDashboard !== req.params.presetDashboard) {
        return res
          .status(400)
          .json({ error: 'Preset dashboard in body and params do not match' });
      }

      const newPresetDashboardFilter = await createPresetFilter(
        teamIdOf(teamId),
        filter,
      );

      return res.json(newPresetDashboardFilter);
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  '/preset/:presetDashboard/filter/:id',
  validateRequest({
    params: z.object({
      presetDashboard: z.nativeEnum(PresetDashboard),
      id: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      const { presetDashboard, id } = req.params;

      const deleted = await deletePresetFilter(
        teamIdOf(teamId),
        presetDashboard,
        id,
      );

      if (!deleted) {
        return res.status(404).send();
      }

      return res.json(deleted);
    } catch (e) {
      next(e);
    }
  },
);

export default router;
