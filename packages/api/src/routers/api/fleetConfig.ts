import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  FleetConfigContentSchema,
  RolloutSelectorSchema,
} from '@/fleet/fleetConfigSchema';
import {
  assertFleetTransactionsReady,
  getFleetConfigHistory,
  getOrCreateFleetConfig,
  mutateFleetConfig,
} from '@/fleet/fleetConfigService';
import {
  getRolloutStatus,
  previewRollout,
  startRollout,
} from '@/fleet/rolloutService';
import { getNonNullUserWithTeam, isUserAuthenticated } from '@/middleware/auth';
import { assertSupportedFleetContent } from '@/services/supportedFleetConfig';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const EmptyQuerySchema = z.object({}).strict();
const VersionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ReasonSchema = z.string().trim().min(1).max(512);
const MutationBodySchema = z
  .object({
    expectedVersion: VersionSchema,
    content: FleetConfigContentSchema,
    reason: ReasonSchema,
  })
  .strict();
const PreviewBodySchema = z
  .object({ selector: RolloutSelectorSchema, toVersion: VersionSchema })
  .strict();
const StartBodySchema = PreviewBodySchema.extend({
  expectedVersion: VersionSchema,
  reason: ReasonSchema,
}).strict();
const RollbackBodySchema = z
  .object({
    selector: RolloutSelectorSchema,
    expectedVersion: VersionSchema,
    reason: ReasonSchema,
  })
  .strict();
const HistoryQuerySchema = z
  .object({
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-9][0-9]|100)$/)
      .optional(),
  })
  .strict();

const fleetConfigRequestsCounter = getCounter('hyperdx.fleet.config_requests', {
  description:
    'Count of fleet configuration API requests, labeled by bounded operation and outcome.',
});

const requestIdentity = (req: express.Request) => {
  const { teamId, userId, email } = getNonNullUserWithTeam(req);
  const team = teamId.toString();
  const actor = { userId: userId.toString(), email };
  setBusinessContext({ teamId: team, userId: actor.userId, email });
  return { team, actor };
};

const router = express.Router();
router.use(isUserAuthenticated);
router.use(async (_req, _res, next) => {
  try {
    await assertFleetTransactionsReady();
    next();
  } catch (error) {
    next(error);
  }
});

router.get(
  '/',
  validateRequest({ query: EmptyQuerySchema }),
  async (req, res, next) => {
    try {
      const { team } = requestIdentity(req);
      const fleetConfig = await getOrCreateFleetConfig(team);
      fleetConfigRequestsCounter.add(1, {
        operation: 'read',
        outcome: 'success',
      });
      res.json(fleetConfig);
    } catch (error) {
      fleetConfigRequestsCounter.add(1, {
        operation: 'read',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.put(
  '/',
  validateRequest({ query: EmptyQuerySchema, body: MutationBodySchema }),
  async (req, res, next) => {
    try {
      const { team, actor } = requestIdentity(req);
      const body = MutationBodySchema.parse(req.body);
      assertSupportedFleetContent(body.content);
      const fleetConfig = await mutateFleetConfig({
        team,
        expectedVersion: body.expectedVersion,
        actor,
        mutate: () => body.content,
        reason: body.reason,
      });
      fleetConfigRequestsCounter.add(1, {
        operation: 'mutate',
        outcome: 'success',
      });
      res.json(fleetConfig);
    } catch (error) {
      fleetConfigRequestsCounter.add(1, {
        operation: 'mutate',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.get(
  '/history',
  validateRequest({ query: HistoryQuerySchema }),
  async (req, res, next) => {
    try {
      const { team } = requestIdentity(req);
      const query = HistoryQuerySchema.parse(req.query);
      const data = await getFleetConfigHistory(
        team,
        query.limit == null ? 100 : Number(query.limit),
      );
      fleetConfigRequestsCounter.add(1, {
        operation: 'history',
        outcome: 'success',
      });
      res.json({ data });
    } catch (error) {
      fleetConfigRequestsCounter.add(1, {
        operation: 'history',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.post(
  '/rollouts/preview',
  validateRequest({ query: EmptyQuerySchema, body: PreviewBodySchema }),
  async (req, res, next) => {
    try {
      const { team } = requestIdentity(req);
      const body = PreviewBodySchema.parse(req.body);
      const preview = await previewRollout({ team, ...body });
      fleetConfigRequestsCounter.add(1, {
        operation: 'preview',
        outcome: 'success',
      });
      res.json(preview);
    } catch (error) {
      fleetConfigRequestsCounter.add(1, {
        operation: 'preview',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.post(
  '/rollouts',
  validateRequest({ query: EmptyQuerySchema, body: StartBodySchema }),
  async (req, res, next) => {
    try {
      const { team, actor } = requestIdentity(req);
      const body = StartBodySchema.parse(req.body);
      const fleetConfig = await startRollout({ team, actor, ...body });
      fleetConfigRequestsCounter.add(1, {
        operation: 'start',
        outcome: 'success',
      });
      res.status(201).json(fleetConfig);
    } catch (error) {
      fleetConfigRequestsCounter.add(1, {
        operation: 'start',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.post(
  '/rollbacks',
  validateRequest({ query: EmptyQuerySchema, body: RollbackBodySchema }),
  async (req, res, next) => {
    try {
      const { team, actor } = requestIdentity(req);
      const body = RollbackBodySchema.parse(req.body);
      const fleetConfig = await getOrCreateFleetConfig(team);
      const rolledBack = await startRollout({
        team,
        actor,
        selector: body.selector,
        toVersion: fleetConfig.lastKnownGoodVersion,
        expectedVersion: body.expectedVersion,
        reason: body.reason,
        replaceActive: true,
      });
      fleetConfigRequestsCounter.add(1, {
        operation: 'rollback',
        outcome: 'success',
      });
      res.status(201).json(rolledBack);
    } catch (error) {
      fleetConfigRequestsCounter.add(1, {
        operation: 'rollback',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.get(
  '/rollouts/status',
  validateRequest({ query: EmptyQuerySchema }),
  async (req, res, next) => {
    try {
      const { team } = requestIdentity(req);
      const status = await getRolloutStatus(team);
      fleetConfigRequestsCounter.add(1, {
        operation: 'status',
        outcome: 'success',
      });
      res.json(status);
    } catch (error) {
      fleetConfigRequestsCounter.add(1, {
        operation: 'status',
        outcome: 'error',
      });
      next(error);
    }
  },
);

export default router;
