import {
  can,
  effectiveRole,
} from '@hyperdx/common-utils/dist/governancePermissions';
import type { SplExecutionRequest } from '@hyperdx/common-utils/dist/splExecution';
import { Connection } from '@hyperdx/common-utils/dist/types';
import type { NextFunction, Request, Response } from 'express';
import type {} from 'express-session';
import { serializeError } from 'serialize-error';

import * as config from '@/config';
import { findUserByAccessKey } from '@/controllers/user';
import type { QuerySeconds } from '@/governance/queryLimits';
import { authorizeRequest } from '@/middleware/permissions';
import { callerIsKnown, refusePassword } from '@/requestLimit';
import type { UserRecord } from '@/storage/teams';
import { TooManyPasswordChecksError } from '@/storage/teams/passwords';
import {
  getStaticFeatureFlags,
  setBusinessContext,
} from '@/utils/instrumentation';
import logger from '@/utils/logger';
import type { ManagedProxyQueryLimits } from '@/utils/managedProxyQueryLimits';
import { continueAsCaller } from '@/utils/queryCaller';

declare global {
  namespace Express {
    // Use `_id`. Nothing may depend on the text copy of it here.
    interface User extends Omit<UserRecord, 'id'> {}
  }
  namespace Express {
    interface Request {
      _hdx_connection?: Connection;
      _hdx_spl_request?: SplExecutionRequest;
      _hdx_managed_database?: string;
      _hdx_managed_query_limits?: ManagedProxyQueryLimits;
      _hdx_query_seconds?: QuerySeconds;
    }
  }
}

declare module 'express-session' {
  interface Session {
    messages: string[]; // Set by passport
    passport: { user: string }; // Set by passport
    /** The user's number when this session began, see IUser. */
    sessionVersion?: number;
  }
}

export function redirectToDashboard(req: Request, res: Response) {
  // Use 303 See Other so browsers always follow the redirect with GET, even
  // when the original request was a POST (e.g. /login/password). Without an
  // explicit status, Express sends 302 and some browsers/proxies preserve the
  // POST method, which produces a 405 on Next.js pages that only accept GET.
  // The destination is the app root so client-side routing in LandingPage
  // decides where to send the user (/search if logged in, /login otherwise).
  // This avoids hard-coding /search here, which fails when the post-login
  // host differs from the configured FRONTEND_URL (e.g. Vercel previews).
  if (req?.user?.team) {
    return res.redirect(303, `${config.FRONTEND_REDIRECT_BASE}/`);
  } else {
    logger.error(
      { userId: req?.user?._id },
      'Password login for user failed, user or team not found',
    );
    res.redirect(303, `${config.FRONTEND_REDIRECT_BASE}/login?err=unknown`);
  }
}

/** Answers "busy" when there are too many passwords to check at once. */
export function handleTooManyPasswords(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (!(err instanceof TooManyPasswordChecksError) || res.headersSent)
    return next(err);
  refusePassword(req, res);
}

export function handleAuthError(
  err: any,
  req: Request,
  res: Response,
  next: NextFunction,
) {
  logger.debug({ authErr: serializeError(err) }, 'Auth error');
  if (res.headersSent) {
    return next(err);
  }

  // Get the latest auth error message
  const lastMessage = req.session.messages?.at(-1);
  logger.debug(`Auth error last message: ${lastMessage}`);

  const returnErr =
    lastMessage === 'Password or username is incorrect'
      ? 'authFail'
      : lastMessage === 'Too many failed sign-ins'
        ? 'tooManyTries'
        : lastMessage ===
            'Authentication method password is not allowed by your team admin.'
          ? 'passwordAuthNotAllowed'
          : 'unknown';

  // 303 forces GET on the redirected request even when the original request
  // was a POST (e.g. /login/password failure path).
  res.redirect(303, `${config.FRONTEND_REDIRECT_BASE}/login?err=${returnErr}`);
}

export function getAccessKeyFromRequest(req: Request): string | undefined {
  return req.headers.authorization?.split('Bearer ')[1];
}

export async function validateUserAccessKey(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const key = getAccessKeyFromRequest(req);
  if (!key) {
    return res.sendStatus(401);
  }

  const user = await findUserByAccessKey(key);
  if (!user) {
    return res.sendStatus(401);
  }

  req.user = user;
  callerIsKnown(req);

  // Attribute access-key authenticated requests (external API v2 + MCP HTTP)
  // with team/user context so their traces are searchable during incidents.
  setBusinessContext({
    teamId: user.team?.toString(),
    userId: user._id?.toString(),
    email: user.email,
    ...getStaticFeatureFlags(),
  });

  return authorizeRequest(req, res, next);
}

export function isUserAuthenticated(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (config.IS_LOCAL_APP_MODE) {
    // If local app mode is enabled, skip authentication
    logger.warn('Skipping authentication in local app mode');
    req.user = {
      // @ts-ignore
      _id: '_local_user_',
      email: 'local-user@hyperdx.io',
      // @ts-ignore
      team: '_local_team_',
      role: 'owner',
    };
    setBusinessContext({
      teamId: '_local_team_',
      userId: '_local_user_',
      'hyperdx.local_mode': true,
      ...getStaticFeatureFlags(),
    });
    return continueAsCaller(req, res, next);
  }

  if (req.isAuthenticated()) {
    // Attach incident-remediation context to the trace and active span.
    setBusinessContext({
      teamId: req.user?.team?.toString(),
      userId: req.user?._id?.toString(),
      email: req.user?.email,
      ...getStaticFeatureFlags(),
    });

    return authorizeRequest(req, res, next);
  }
  res.sendStatus(401);
}

export function getNonNullUserWithTeam(req: Pick<Request, 'user'>) {
  const user = req.user;

  if (!user) {
    throw new Error('User is not authenticated');
  }

  if (!user.team) {
    throw new Error(`User ${user._id} is not associated with a team`);
  }

  return {
    teamId: user.team,
    userId: user._id,
    email: user.email,
    lifecycleOperator: can(effectiveRole(user), 'pipeline:write'),
  };
}
