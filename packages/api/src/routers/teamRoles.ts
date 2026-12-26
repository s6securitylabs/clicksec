import { RoleSchema } from '@hyperdx/common-utils/dist/governancePermissions';
import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { changeTeamRole } from '@/governance/roleManagement';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router();

router.patch(
  '/member/:id/role',
  validateRequest({
    params: z.object({ id: objectIdSchema }),
    body: z.object({ role: RoleSchema }).strict(),
  }),
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);
      const result = await changeTeamRole({
        teamId: teamId.toString(),
        actorId: userId.toString(),
        userId: req.params.id,
        role: req.body.role,
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  },
);

export default router;
