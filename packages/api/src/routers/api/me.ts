import {
  can,
  effectiveRole,
  permissionsForRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import type { MeApiResponse } from '@hyperdx/common-utils/dist/types';
import { MeApiResponseSchema } from '@hyperdx/common-utils/dist/types';
import express from 'express';

import { AI_API_KEY, ANTHROPIC_API_KEY } from '@/config';
import { getTeam } from '@/controllers/team';
import { beginAudit, completeAudit } from '@/governance/audit';
import {
  getNonNullUserWithTeam,
  handleTooManyPasswords,
} from '@/middleware/auth';
import { teamIdOf } from '@/storage/core';
import { hasPassword, replaceAccessKey } from '@/storage/teams';
import { changeOwnPassword } from '@/storage/teams/allTeams';
import { TooManyFailedSignInsError } from '@/storage/teams/signInLimits';
import { Api404Error } from '@/utils/errors';
import { sendJson } from '@/utils/serialization';
import { callerOf } from '@/utils/signInCaller';
import { passwordSchema } from '@/utils/validators';

const router = express.Router();

router.get('/', async (req, res: express.Response<MeApiResponse>, next) => {
  try {
    if (req.user == null) {
      throw new Api404Error('Request without user found');
    }

    const {
      _id: id,
      accessKey,
      createdAt,
      email,
      name,
      team: teamId,
    } = req.user;

    const team = await getTeam(teamId);
    if (team == null) {
      throw new Api404Error(`Team not found for user ${id}`);
    }
    const role = effectiveRole(req.user);
    const publicTeam = MeApiResponseSchema.shape.team.parse({
      ...team,
      apiKey: can(role, 'credentials:manage') ? team.apiKey : '',
    });

    return sendJson(res, {
      accessKey,
      createdAt,
      email,
      id,
      name,
      team: publicTeam,
      role,
      permissions: [...permissionsForRole(role)],
      hasPassword: await hasPassword(teamIdOf(team._id), id.toString()),
      aiAssistantEnabled: !!(AI_API_KEY || ANTHROPIC_API_KEY),
    });
  } catch (e) {
    next(e);
  }
});

/**
 * Everybody may change these for themselves, so the check of roles writes no
 * audit record. This writes one, without any value.
 */
const audited =
  (operation: string, work: express.RequestHandler): express.RequestHandler =>
  async (req, res, next) => {
    try {
      const { teamId, userId } = getNonNullUserWithTeam(req);
      let auditId: string;
      try {
        auditId = await beginAudit({
          teamId: teamId.toString(),
          actorId: userId.toString(),
          permission: 'account:self',
          operation,
          role: effectiveRole(req.user ?? {}),
          resource: { type: 'user', id: userId.toString() },
        });
      } catch {
        return res
          .status(503)
          .json({ message: 'Privileged audit storage is unavailable' });
      }
      res.once('finish', () => {
        void completeAudit(teamId.toString(), auditId, res.statusCode).catch(
          () => undefined,
        );
      });
      await work(req, res, next);
    } catch (e) {
      next(e);
    }
  };

router.post(
  '/password',
  audited('account.change-password', async (req, res) => {
    const refuse = (status: number, message: string, field?: string) =>
      res.status(status).json({ message, field });
    const { currentPassword, newPassword } = req.body ?? {};
    if (typeof currentPassword !== 'string' || !currentPassword)
      return refuse(400, 'Enter your present password.', 'currentPassword');
    const wanted = passwordSchema.safeParse(newPassword);
    if (!wanted.success)
      return refuse(400, wanted.error.issues[0].message, 'newPassword');
    if (wanted.data === currentPassword)
      return refuse(400, 'This is your present password.', 'newPassword');

    const { _id, email } = req.user!;
    let result: Awaited<ReturnType<typeof changeOwnPassword>>;
    try {
      result = await changeOwnPassword(
        { _id, email },
        currentPassword,
        wanted.data,
        callerOf(req),
      );
    } catch (error) {
      if (!(error instanceof TooManyFailedSignInsError)) throw error;
      return refuse(
        429,
        'Too many failed tries. Wait two minutes, then try again.',
      );
    }
    if (!result.changed)
      return result.reason === 'no password'
        ? refuse(409, 'You sign in without a password.')
        : refuse(400, 'This is not your present password.', 'currentPassword');
    // All other sessions have ended. This one goes on under a new id, so that a
    // copy of its cookie has ended as well.
    const user = { ...req.user!, sessionVersion: result.sessionVersion };
    await new Promise<void>((resolve, reject) =>
      req.login(user, error => (error ? reject(error) : resolve())),
    );
    return res.json({ status: 'success' });
  }),
);

router.post(
  '/access-key',
  audited('account.replace-access-key', async (req, res) => {
    const { teamId, userId } = getNonNullUserWithTeam(req);
    const accessKey = await replaceAccessKey(
      teamIdOf(teamId),
      userId.toString(),
    );
    if (accessKey == null) throw new Api404Error('User not found');
    return res.json({ accessKey });
  }),
);

router.use(handleTooManyPasswords);

export default router;
