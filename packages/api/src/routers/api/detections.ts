import express from 'express';
import { z } from 'zod';
import { processRequest } from 'zod-express-middleware';

import { SUPPORTED_PROFILE } from '@/config';
import {
  listDetectionVersions,
  rollbackDetection,
  RollbackReferenceMissingError,
} from '@/controllers/detectionHistory';
import { PreviewBoundsError } from '@/controllers/detectionPreview';
import {
  LivePreviewUnavailableError,
  previewDetectionLive,
} from '@/controllers/detectionPreviewLive';
import { LiveDetectionPreviewSchema } from '@/controllers/detectionPreviewSchema';
import {
  createWorkspaceDetection,
  DetectionDefinitionSchema,
  detectionWorkspaceDocument,
  setWorkspaceDetectionEnabled,
  updateWorkspaceDetection,
} from '@/controllers/detectionWorkspace';
import { getTeamWebhooks } from '@/controllers/webhook';
import type {} from '@/middleware/auth';
import Alert from '@/models/alert';
import { applyDetectionVersionedMutation } from '@/models/detectionVersionHistory';
import { SavedSearch } from '@/models/savedSearch';
import { isSenderRunning } from '@/storage/notifications/allTeams';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import { objectIdSchema } from '@/utils/zod';

import detectionExecutions from './detectionExecutions';
import detectionOperator from './detectionOperator';

const router = express.Router();
const params = z.object({ id: objectIdSchema });
const version = z.number().int().positive();
const outcomes = getCounter('hyperdx.detections.workspace_requests', {
  description: 'Detection workspace request outcomes.',
});
router.use((req, res, next) => {
  if (!req.user?.team) return res.sendStatus(403);
  setBusinessContext({
    teamId: req.user.team.toString(),
    userId: req.user._id.toString(),
  });
  res.once('finish', () =>
    outcomes.add(1, { method: req.method, status: String(res.statusCode) }),
  );
  next();
});
router.get('/catalog', async (req, res, next) => {
  try {
    const team = req.user!.team;
    const [savedSearches, allWebhooks] = await Promise.all([
      SavedSearch.find({ team, spl: null })
        .select('_id name source where whereLanguage select filters')
        .sort({ name: 1 })
        .limit(500)
        .lean(),
      getTeamWebhooks(team),
    ]);
    const webhooks = [...allWebhooks.values()]
      .map(({ id, name, service }) => ({ _id: id, name, service }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, 100);
    return res.json({
      data: { savedSearches, webhooks },
      limits: { savedSearches: 500, webhooks: 100 },
    });
  } catch (error) {
    next(error);
  }
});
// Whether waiting messages are being sent. Null stands for unknown.
router.get('/sender', async (_req, res) => {
  res.json({ running: await isSenderRunning().catch(() => null) });
});
router.get('/', async (req, res, next) => {
  try {
    const team = req.user!.team;
    const [alerts, total] = await Promise.all([
      Alert.find({ team, tombstonedAt: { $exists: false } })
        .sort({ updatedAt: -1 })
        .limit(200),
      Alert.countDocuments({ team, tombstonedAt: { $exists: false } }),
    ]);
    return res.json({
      data: alerts.map(detectionWorkspaceDocument),
      total,
      limit: 200,
    });
  } catch (error) {
    next(error);
  }
});
router.post(
  '/',
  processRequest({ body: DetectionDefinitionSchema }),
  async (req, res, next) => {
    try {
      const user = req.user!;
      const alert = await createWorkspaceDetection(
        user.team!.toString(),
        req.body,
        { userId: user._id.toString(), email: user.email },
      );
      return res.json({ data: detectionWorkspaceDocument(alert) });
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/preview',
  processRequest({ body: LiveDetectionPreviewSchema }),
  async (req, res, next) => {
    try {
      const input = LiveDetectionPreviewSchema.parse(req.body);
      const data = await previewDetectionLive({
        ...input,
        team: req.user!.team!.toString(),
        from: new Date(input.from),
        to: new Date(input.to),
      });
      return res.json({ data });
    } catch (error) {
      if (error instanceof PreviewBoundsError)
        return res.status(400).json({ message: error.message });
      if (error instanceof LivePreviewUnavailableError)
        return res.status(503).json({ message: error.message });
      next(error);
    }
  },
);
router.use('/:id', detectionExecutions);
router.use('/:id', detectionOperator);
router.get(
  '/:id/versions',
  processRequest({ params }),
  async (req, res, next) => {
    try {
      const data = await listDetectionVersions(
        req.user!.team!.toString(),
        req.params.id,
      );
      return data ? res.json({ data }) : res.sendStatus(404);
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/:id/rollback',
  processRequest({
    params,
    body: z
      .object({ targetVersion: version, expectedVersion: version })
      .strict(),
  }),
  async (req, res, next) => {
    try {
      const user = req.user!;
      const alert = await rollbackDetection(
        user.team!.toString(),
        req.params.id,
        {
          ...req.body,
          forceDisabled: true,
          supportedOnly: SUPPORTED_PROFILE === 'single-node',
        },
        { userId: user._id.toString(), email: user.email },
      );
      if (!alert) return res.sendStatus(404);
      return res.json({ data: detectionWorkspaceDocument(alert) });
    } catch (error) {
      if (error instanceof RollbackReferenceMissingError)
        return res.status(409).json({
          message:
            'The recorded Source or notification destination is unavailable; no rollback was applied',
        });
      next(error);
    }
  },
);
router.get('/:id', processRequest({ params }), async (req, res, next) => {
  try {
    const alert = await Alert.findOne({
      _id: req.params.id,
      team: req.user!.team,
      tombstonedAt: { $exists: false },
    });
    return alert
      ? res.json({ data: detectionWorkspaceDocument(alert) })
      : res.sendStatus(404);
  } catch (error) {
    next(error);
  }
});
router.patch(
  '/:id',
  processRequest({
    params,
    body: DetectionDefinitionSchema.and(z.object({ expectedVersion: version })),
  }),
  async (req, res, next) => {
    try {
      const user = req.user!;
      const alert = await updateWorkspaceDetection(
        user.team!.toString(),
        req.params.id,
        req.body.expectedVersion,
        req.body,
        { userId: user._id.toString(), email: user.email },
      );
      return res.json({ data: detectionWorkspaceDocument(alert) });
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/:id/enabled',
  processRequest({
    params,
    body: z.object({ enabled: z.boolean(), expectedVersion: version }).strict(),
  }),
  async (req, res, next) => {
    try {
      const user = req.user!;
      const alert = await setWorkspaceDetectionEnabled(
        user.team!.toString(),
        req.params.id,
        req.body.expectedVersion,
        req.body.enabled,
        { userId: user._id.toString(), email: user.email },
      );
      return res.json({ data: detectionWorkspaceDocument(alert) });
    } catch (error) {
      next(error);
    }
  },
);
router.delete(
  '/:id',
  processRequest({
    params,
    body: z.object({ expectedVersion: version }).strict(),
  }),
  async (req, res, next) => {
    try {
      const user = req.user!;
      await applyDetectionVersionedMutation({
        team: user.team!.toString(),
        detectionId: req.params.id,
        expectedVersion: req.body.expectedVersion,
        actor: { userId: user._id.toString(), email: user.email },
        reason: 'Detection deleted',
        mutate: () => ({ tombstone: true }),
      });
      return res.sendStatus(200);
    } catch (error) {
      next(error);
    }
  },
);
export default router;
