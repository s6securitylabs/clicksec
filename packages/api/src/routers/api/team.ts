import {
  can,
  effectiveRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import type {
  RotateApiKeyApiResponse,
  TeamApiResponse,
  TeamInvitationsApiResponse,
  TeamMembersApiResponse,
  TeamTagsApiResponse,
  UpdateClickHouseSettingsApiResponse,
} from '@hyperdx/common-utils/dist/types';
import {
  TeamApiResponseSchema,
  TeamClickHouseSettingsUpdateSchema,
} from '@hyperdx/common-utils/dist/types';
import crypto from 'crypto';
import express from 'express';
import pick from 'lodash/pick';
import { z } from 'zod';
import { processRequest, validateRequest } from 'zod-express-middleware';

import {
  ApiKeyRotationInProgressError,
  getTags,
  getTeam,
  getTeamInviteUrl,
  issueEnrollmentToken,
  listEnrollmentTokens,
  revokeEnrollmentToken,
  rotateTeamApiKey,
  setTeamName,
  updateTeamClickhouseSettings,
} from '@/controllers/team';
import {
  deleteTeamMember,
  findUserByEmail,
  findUsersByTeam,
} from '@/controllers/user';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import teamRoles from '@/routers/teamRoles';
import { teamIdOf } from '@/storage/core';
import {
  createInvite,
  deleteInvite,
  findInviteByEmail,
  listInvites,
} from '@/storage/teams';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import { sendJson } from '@/utils/serialization';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router();
router.use(teamRoles);

const credentialRotationsCounter = getCounter(
  'hyperdx.fleet.credential_rotations',
  {
    description:
      'Count of team ingestion credential rotation attempts, labeled by bounded outcome.',
  },
);
const enrollmentTokenRequestsCounter = getCounter(
  'hyperdx.fleet.enrollment_token_requests',
  {
    description:
      'Count of enrollment token lifecycle requests, labeled by bounded operation and outcome.',
  },
);

type TeamApiExpRes = express.Response<TeamApiResponse>;
router.get('/', async (req, res: TeamApiExpRes, next) => {
  try {
    const teamId = req.user?.team;
    const userId = req.user?._id;

    if (teamId == null) {
      throw new Error(`User ${req.user?._id} not associated with a team`);
    }
    if (userId == null) {
      throw new Error(`User has no id`);
    }

    const team = await getTeam(teamId);
    if (team == null) {
      throw new Error(`Team ${teamId} not found for user ${userId}`);
    }

    sendJson(
      res,
      TeamApiResponseSchema.parse({
        _id: team._id.toString(),
        name: team.name,
        createdAt: team.createdAt.toISOString(),
        allowedAuthMethods: team.allowedAuthMethods,
        isMetricsSeriesTableEnabled: team.isMetricsSeriesTableEnabled,
        apiKey:
          req.user && can(effectiveRole(req.user), 'credentials:manage')
            ? team.apiKey
            : '',
      }),
    );
  } catch (e) {
    next(e);
  }
});

type RotateApiKeyExpRes = express.Response<RotateApiKeyApiResponse>;
router.patch(
  '/apiKey',
  validateRequest({
    body: z
      .object({
        gracePeriodMinutes: z
          .number()
          .int()
          .min(5)
          .max(24 * 60)
          .default(60),
      })
      .strict(),
  }),
  async (req, res: RotateApiKeyExpRes, next) => {
    try {
      const { teamId, userId, email } = getNonNullUserWithTeam(req);
      setBusinessContext({
        teamId: teamId.toString(),
        userId: userId.toString(),
        email,
        'hyperdx.fleet.operation': 'rotate_ingestion_credential',
      });
      const team = await rotateTeamApiKey(teamId, req.body.gracePeriodMinutes);
      if (team.apiKey == null) {
        throw new Error(`Failed to rotate API key for team ${teamId}`);
      }
      credentialRotationsCounter.add(1, { outcome: 'rotated' });
      res.json({ newApiKey: team.apiKey });
    } catch (error) {
      if (error instanceof ApiKeyRotationInProgressError) {
        credentialRotationsCounter.add(1, { outcome: 'grace_active' });
        res.sendStatus(409);
        return;
      }
      credentialRotationsCounter.add(1, { outcome: 'error' });
      next(error);
    }
  },
);

const enrollmentTokenIssueSchema = z
  .object({
    instanceUid: z.string().regex(/^[0-9a-f]{32}$/),
    role: z.enum(['edge', 'gateway']).optional(),
    expiresInMinutes: z
      .number()
      .int()
      .min(5)
      .max(24 * 60)
      .default(60),
  })
  .strict();

router.post(
  '/enrollment-tokens',
  validateRequest({ body: enrollmentTokenIssueSchema }),
  async (req, res, next) => {
    try {
      const { teamId, userId, email } = getNonNullUserWithTeam(req);
      setBusinessContext({
        teamId: teamId.toString(),
        userId: userId.toString(),
        email,
        'hyperdx.fleet.operation': 'issue_enrollment_token',
      });
      const { token, rawToken } = await issueEnrollmentToken({
        teamId,
        instanceUid: req.body.instanceUid,
        role: req.body.role,
        expiresInMinutes: req.body.expiresInMinutes ?? 60,
        createdBy: userId,
      });
      enrollmentTokenRequestsCounter.add(1, {
        operation: 'issue',
        outcome: 'success',
      });
      res.status(201).json({
        id: token._id.toString(),
        token: rawToken,
        prefix: token.prefix,
        instanceUid: token.instanceUid,
        ...(token.role ? { role: token.role } : {}),
        expiresAt: token.expiresAt.toISOString(),
      });
    } catch (error) {
      enrollmentTokenRequestsCounter.add(1, {
        operation: 'issue',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.get(
  '/enrollment-tokens',
  validateRequest({ query: z.object({}).strict() }),
  async (req, res, next) => {
    try {
      const { teamId, userId, email } = getNonNullUserWithTeam(req);
      setBusinessContext({
        teamId: teamId.toString(),
        userId: userId.toString(),
        email,
        'hyperdx.fleet.operation': 'list_enrollment_tokens',
      });
      const tokens = await listEnrollmentTokens(teamId);
      enrollmentTokenRequestsCounter.add(1, {
        operation: 'list',
        outcome: 'success',
      });
      res.json({
        data: tokens.map(token => ({
          id: token._id.toString(),
          prefix: token.prefix,
          instanceUid: token.instanceUid,
          ...(token.role ? { role: token.role } : {}),
          expiresAt: token.expiresAt.toISOString(),
          ...(token.revokedAt
            ? { revokedAt: token.revokedAt.toISOString() }
            : {}),
          createdBy: token.createdBy.toString(),
          createdAt: token.createdAt.toISOString(),
          ...(token.lastUsedAt
            ? { lastUsedAt: token.lastUsedAt.toISOString() }
            : {}),
        })),
      });
    } catch (error) {
      enrollmentTokenRequestsCounter.add(1, {
        operation: 'list',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.post(
  '/enrollment-tokens/:tokenId/revoke',
  validateRequest({
    params: z.object({ tokenId: objectIdSchema }).strict(),
    body: z.object({}).strict(),
  }),
  async (req, res, next) => {
    try {
      const { teamId, userId, email } = getNonNullUserWithTeam(req);
      setBusinessContext({
        teamId: teamId.toString(),
        userId: userId.toString(),
        email,
        'hyperdx.fleet.operation': 'revoke_enrollment_token',
      });
      const revokedRecord = await revokeEnrollmentToken(
        teamId,
        req.params.tokenId,
      );
      if (revokedRecord == null) {
        enrollmentTokenRequestsCounter.add(1, {
          operation: 'revoke',
          outcome: 'not_found',
        });
        res.sendStatus(404);
        return;
      }
      enrollmentTokenRequestsCounter.add(1, {
        operation: 'revoke',
        outcome: 'success',
      });
      res.json({ revokedAt: revokedRecord.revokedAt?.toISOString() });
    } catch (error) {
      enrollmentTokenRequestsCounter.add(1, {
        operation: 'revoke',
        outcome: 'error',
      });
      next(error);
    }
  },
);

router.patch(
  '/name',
  validateRequest({
    body: z.object({
      name: z.string().min(1).max(100),
    }),
  }),
  async (req, res, next) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        throw new Error(`User ${req.user?._id} not associated with a team`);
      }
      const { name } = req.body;
      const team = await setTeamName(teamId, name);
      res.json({ name: team?.name });
    } catch (e) {
      next(e);
    }
  },
);

router.patch(
  '/clickhouse-settings',
  processRequest({
    body: TeamClickHouseSettingsUpdateSchema,
  }),
  async (
    req,
    res: express.Response<UpdateClickHouseSettingsApiResponse>,
    next,
  ) => {
    try {
      const teamId = req.user?.team;
      if (teamId == null) {
        throw new Error(`User ${req.user?._id} not associated with a team`);
      }

      if (Object.keys(req.body).length === 0) {
        return res.json({});
      }

      const team = await updateTeamClickhouseSettings(teamId, req.body);

      res.json(pick(team, Object.keys(req.body)));
    } catch (e) {
      next(e);
    }
  },
);

router.post(
  '/invitation',
  validateRequest({
    body: z.object({
      email: z.string().email(),
      name: z.string().optional(),
      role: z.enum(['viewer', 'analyst', 'operator']).default('viewer'),
    }),
  }),
  async (req, res, next) => {
    try {
      const { email: toEmail, name } = req.body;
      const teamId = req.user?.team;
      const fromEmail = req.user?.email;

      if (teamId == null) {
        throw new Error(`User ${req.user?._id} not associated with a team`);
      }

      if (fromEmail == null) {
        throw new Error(`User ${req.user?._id} doesnt have email`);
      }

      const toUser = await findUserByEmail(toEmail);
      if (toUser) {
        return res.status(400).json({
          message:
            'User already exists. Please contact HyperDX team for support',
        });
      }

      // Normalize email to lowercase for consistency
      const normalizedEmail = toEmail.toLowerCase();

      // Check for existing invitation with normalized email
      const team = teamIdOf(teamId);
      const teamInvite =
        (await findInviteByEmail(team, normalizedEmail)) ??
        (await createInvite(team, {
          name,
          email: normalizedEmail,
          role: req.body.role ?? 'viewer',
          token: crypto.randomBytes(32).toString('hex'),
        }));

      res.json({
        url: getTeamInviteUrl(teamInvite.token),
      });
    } catch (e) {
      next(e);
    }
  },
);

type TeamInviteExpressRes = express.Response<TeamInvitationsApiResponse>;
router.get('/invitations', async (req, res: TeamInviteExpressRes, next) => {
  try {
    const teamId = req.user?.team;
    if (teamId == null) {
      throw new Error(`User ${req.user?._id} not associated with a team`);
    }
    const teamInvites = await listInvites(teamIdOf(teamId));
    res.json({
      data: teamInvites.map(ti => ({
        _id: ti._id.toString(),
        createdAt: ti.createdAt.toISOString(),
        email: ti.email,
        name: ti.name,
        url: getTeamInviteUrl(ti.token),
        // This reply has never read the invited role. The one in the external
        // API does.
        role: 'viewer',
      })),
    });
  } catch (e) {
    next(e);
  }
});

router.delete(
  '/invitation/:id',
  validateRequest({
    params: z.object({
      id: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const id = req.params.id;
      const { teamId } = getNonNullUserWithTeam(req);

      if (!(await deleteInvite(teamIdOf(teamId), id))) {
        return res.sendStatus(404);
      }

      return res.json({ message: 'TeamInvite deleted' });
    } catch (e) {
      next(e);
    }
  },
);

type TeamMembersExpRes = express.Response<TeamMembersApiResponse>;
router.get('/members', async (req, res: TeamMembersExpRes, next) => {
  try {
    const teamId = req.user?.team;
    const userId = req.user?._id;
    if (teamId == null) {
      throw new Error(`User ${req.user?._id} not associated with a team`);
    }
    if (userId == null) {
      throw new Error(`User has no id`);
    }
    const teamUsers = await findUsersByTeam(teamId);
    res.json({
      data: teamUsers.map(user => ({
        _id: user.id,
        ...pick(user, ['email', 'name']),
        hasPasswordAuth: true,
        isCurrentUser: user._id.equals(userId),
        role: effectiveRole(user),
      })),
    });
  } catch (e) {
    next(e);
  }
});

router.delete(
  '/member/:id',
  validateRequest({
    params: z.object({
      id: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const userIdToDelete = req.params.id;
      const teamId = req.user?.team;
      if (teamId == null) {
        throw new Error(`User ${req.user?._id} not associated with a team`);
      }

      const userIdRequestingDelete = req.user?._id;
      if (!userIdRequestingDelete) {
        throw new Error(`Requesting user has no id`);
      }

      await deleteTeamMember(teamId, userIdToDelete, userIdRequestingDelete);

      res.json({ message: 'User deleted' });
    } catch (e) {
      next(e);
    }
  },
);

type TeamTagsExpRes = express.Response<TeamTagsApiResponse>;
router.get('/tags', async (req, res: TeamTagsExpRes, next) => {
  try {
    const teamId = req.user?.team;
    if (teamId == null) {
      throw new Error(`User ${req.user?._id} not associated with a team`);
    }
    const tags = await getTags(teamId);
    return res.json({ data: tags });
  } catch (e) {
    next(e);
  }
});

export default router;
