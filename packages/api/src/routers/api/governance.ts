import express from 'express';
import { validateRequest } from 'zod-express-middleware';

import { auditQuerySchema, listTeamAudit } from '@/governance/auditBrowser';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import archiveExpiryRouter from '@/routers/governanceArchiveExpiry';
import retentionRouter from '@/routers/governanceRetention';
import storageRouter from '@/routers/governanceStorage';
import usageRouter from '@/routers/governanceUsage';

const router = express.Router();
router.use(storageRouter);
router.use(usageRouter);
router.use(retentionRouter);
router.use(archiveExpiryRouter);
router.get(
  '/audit',
  validateRequest({ query: auditQuerySchema }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam({ user: req.user });
      const query = auditQuerySchema.parse(req.query);
      res.json(
        await listTeamAudit({
          teamId: teamId.toString(),
          actorId: userId.toString(),
          query,
        }),
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid audit cursor')
        return res.status(400).json({ message: error.message });
      next(error);
    }
  },
);
export default router;
