import type { InstallationApiResponse } from '@hyperdx/common-utils/dist/types';
import express from 'express';
import { serializeError } from 'serialize-error';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { configureOidcAuthentication, OIDC_STRATEGY_NAME } from '@/auth/oidc';
import * as config from '@/config';
import { silenceAlertByToken } from '@/controllers/alerts';
import { createTeam, isTeamExisting } from '@/controllers/team';
import {
  handleAuthError,
  handleTooManyPasswords,
  redirectToDashboard,
} from '@/middleware/auth';
import { coreProfile } from '@/services/singleNodeHotContract';
import { setupTeamDefaults } from '@/setupDefaults';
import { teamIdOf } from '@/storage/core';
import { isSenderRunning } from '@/storage/notifications/allTeams';
import { addUserToTeam, deleteInvite, type UserRecord } from '@/storage/teams';
import { findInviteByToken, registerUser } from '@/storage/teams/allTeams';
import { TooManyPasswordChecksError } from '@/storage/teams/passwords';
import logger from '@/utils/logger';
import passport from '@/utils/passport';
import { createSenderStatus } from '@/utils/senderStatus';
import { passwordSchema, validatePassword } from '@/utils/validators';

const registrationSchema = z
  .object({
    email: z.string().email(),
    password: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine(data => data.password === data.confirmPassword, {
    message: "Passwords don't match",
    path: ['confirmPassword'],
  });

const router = express.Router();

// Always answers 200: a quiet sender is no reason to restart the app.
const senderStatus = createSenderStatus(isSenderRunning);
router.get('/health', async (req, res) => {
  res.send({
    data: 'OK',
    notificationSender: await senderStatus(),
    version: config.CODE_VERSION,
    ip: req.ip,
    env: config.NODE_ENV,
  });
});

type InstallationEspRes = express.Response<
  InstallationApiResponse & { cases: typeof config.CASE_MODE }
>;
router.get('/installation', async (_, res: InstallationEspRes, next) => {
  try {
    const _isTeamExisting = await isTeamExisting();
    return res.json({
      isTeamExisting: _isTeamExisting,
      cases: config.CASE_MODE,
      oidc: {
        enabled: config.OIDC_ENABLED,
        providerName: config.OIDC_PROVIDER_NAME,
      },
    });
  } catch (e) {
    next(e);
  }
});

const oidcAuthenticate: express.RequestHandler = async (req, res, next) => {
  if (!config.OIDC_ENABLED) return res.sendStatus(404);
  try {
    await configureOidcAuthentication();
    return passport.authenticate(OIDC_STRATEGY_NAME, {
      failureRedirect: `${config.FRONTEND_REDIRECT_BASE}/login?err=oidcAuthFail`,
    })(req, res, next);
  } catch (error) {
    logger.error({ err: error }, 'OIDC provider configuration failed');
    return res.redirect(
      303,
      `${config.FRONTEND_REDIRECT_BASE}/login?err=oidcUnavailable`,
    );
  }
};

router.get('/login/oidc', oidcAuthenticate);
router.get('/login/oidc/callback', oidcAuthenticate, redirectToDashboard);

router.post(
  '/login/password',
  passport.authenticate('local', {
    failWithError: true,
    failureMessage: true,
  }),
  async (req, res, next) => {
    if (!coreProfile()) return next();
    try {
      if (!req.user?.team) return res.sendStatus(403);
      await setupTeamDefaults(req.user.team.toString());
      return next();
    } catch {
      return res
        .status(503)
        .json({ error: 'Original storage provisioning remains unavailable' });
    }
  },
  redirectToDashboard,
  handleTooManyPasswords,
  handleAuthError,
);

router.post(
  '/register/password',
  validateRequest({ body: registrationSchema }),
  async (req, res, next) => {
    try {
      const { email, password } = req.body;

      if (await isTeamExisting()) {
        return res.status(409).json({ error: 'teamAlreadyExists' });
      }

      let user: UserRecord;
      try {
        user = await registerUser(
          { email, lifecycleOperator: true, role: 'owner' },
          password,
        );
      } catch (err) {
        if (err instanceof TooManyPasswordChecksError) throw err;
        logger.error({ err: serializeError(err) }, 'User registration error');
        return res.status(400).json({ error: 'invalid' });
      }

      const team = await createTeam({
        name: `${email}'s Team`,
        collectorAuthenticationEnforced: true,
      });
      await addUserToTeam(teamIdOf(team._id), user.id, { name: email });

      // Set up default connections and sources for this new team
      try {
        await setupTeamDefaults(team._id.toString());
      } catch (error) {
        if (coreProfile())
          return res.status(503).json({
            error:
              'Original storage provisioning remains unavailable; sign in to retry',
          });
        logger.error(
          { err: serializeError(error) },
          'Failed to setup team defaults',
        );
        // Continue with registration even if setup defaults fails
      }

      return passport.authenticate('local')(req, res, () => {
        if (req?.user?.team) {
          return res.status(200).json({ status: 'success' });
        }

        logger.error(
          { userId: req?.user?._id },
          'Password login for user failed, user or team not found',
        );
        return res.status(400).json({ error: 'invalid' });
      });
    } catch (e) {
      next(e);
    }
  },
  handleTooManyPasswords,
);

router.get('/logout', (req, res, next) => {
  req.logout(function (err) {
    if (err) {
      return next(err);
    }
    res.redirect(`${config.FRONTEND_REDIRECT_BASE}/login`);
  });
});

// TODO: rename this ?
router.post('/team/setup/:token', async (req, res, next) => {
  try {
    const { password } = req.body;
    const { token } = req.params;

    if (!validatePassword(password)) {
      return res.redirect(
        `${config.FRONTEND_REDIRECT_BASE}/join-team?err=invalid&token=${token}`,
      );
    }

    const teamInvite = await findInviteByToken(
      token,
      new Date(Date.now() - 30 * 86_400_000),
    );
    if (!teamInvite) {
      return res.status(401).send('Invalid token');
    }

    let user: UserRecord;
    try {
      user = await registerUser(
        {
          email: teamInvite.email,
          name: teamInvite.email,
          team: teamInvite.teamId,
          role: teamInvite.role ?? 'viewer',
        },
        password,
      );
    } catch (err) {
      if (err instanceof TooManyPasswordChecksError) throw err;
      logger.error({ err: serializeError(err) }, 'Team setup error');
      return res.redirect(
        `${config.FRONTEND_REDIRECT_BASE}/join-team?token=${token}&err=500`,
      );
    }

    await deleteInvite(teamIdOf(teamInvite.teamId), teamInvite._id.toString());

    req.login(user, err => {
      if (err) {
        return next(err);
      }
      redirectToDashboard(req, res);
    });
  } catch (e) {
    next(e);
  }
});
router.use('/team/setup', handleTooManyPasswords);

router.get('/ext/silence-alert/:token', async (req, res) => {
  let isError = false;

  try {
    const token = req.params.token;
    await silenceAlertByToken(token);
  } catch (e) {
    isError = true;
    logger.error({ err: e }, 'Failed to silence alert');
  }

  // TODO: Create a template for utility pages
  return res.send(`
  <html>
    <head>
      <title>ClickSec</title>
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <style>
        body { font-family: system-ui, sans-serif; margin: 3rem auto; max-width: 40rem; padding: 0 1rem; }
      </style>
    </head>
    <body>
      <main>
        ${
          isError
            ? '<p><strong>Link is invalid or expired.</strong> Please try again.</p>'
            : '<p><strong>Alert silenced.</strong> You can close this window now.</p>'
        }
        <a href="${config.FRONTEND_URL}">Back to ClickSec</a>
      </main>
    </body>
  </html>`);
});

export default router;
