import express from 'express';
import { z } from 'zod';
import { processRequest } from 'zod-express-middleware';

import { detectionWorkspaceDocument } from '@/controllers/detectionWorkspace';
import Alert from '@/models/alert';
import { VersionConflictError } from '@/models/versionHistory';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router({ mergeParams: true });
const params = z.object({ id: objectIdSchema });
const version = z.number().int().positive();
async function setMute(
  team: string,
  id: string,
  expectedVersion: number,
  actorId: string,
  mutedUntil?: string,
) {
  const versionFilter =
    expectedVersion === 1
      ? { $or: [{ version: 1 }, { version: { $exists: false } }] }
      : { version: expectedVersion };
  const updated = await Alert.findOneAndUpdate(
    { _id: id, team, tombstonedAt: { $exists: false }, ...versionFilter },
    mutedUntil
      ? {
          $set: {
            silenced: {
              by: actorId,
              at: new Date(),
              until: new Date(mutedUntil),
            },
          },
        }
      : { $unset: { silenced: 1 } },
    { new: true, runValidators: true },
  );
  if (!updated) {
    if (!(await Alert.exists({ _id: id, team }))) return null;
    throw new VersionConflictError();
  }
  return updated;
}
router.post(
  '/mute',
  processRequest({
    params,
    body: z.union([
      z
        .object({
          expectedVersion: version,
          minutes: z.number().int().min(1).max(44640),
        })
        .strict(),
      z
        .object({
          expectedVersion: version,
          mutedUntil: z
            .string()
            .datetime()
            .refine(
              value =>
                new Date(value).getTime() > Date.now() &&
                new Date(value).getTime() <= Date.now() + 31 * 86400000,
              'Mute must end within the next 31 days',
            ),
        })
        .strict(),
    ]),
  }),
  async (req, res, next) => {
    try {
      const user = req.user!;
      const alert = await setMute(
        user.team!.toString(),
        req.params.id,
        req.body.expectedVersion,
        user._id.toString(),
        'minutes' in req.body
          ? new Date(Date.now() + req.body.minutes * 60000).toISOString()
          : req.body.mutedUntil,
      );
      return alert
        ? res.json({ data: detectionWorkspaceDocument(alert) })
        : res.sendStatus(404);
    } catch (error) {
      next(error);
    }
  },
);
router.delete(
  '/mute',
  processRequest({
    params,
    body: z.object({ expectedVersion: version }).strict(),
  }),
  async (req, res, next) => {
    try {
      const user = req.user!;
      const alert = await setMute(
        user.team!.toString(),
        req.params.id,
        req.body.expectedVersion,
        user._id.toString(),
      );
      return alert
        ? res.json({ data: detectionWorkspaceDocument(alert) })
        : res.sendStatus(404);
    } catch (error) {
      next(error);
    }
  },
);
export default router;
