import type { Request } from 'express';
import passport from 'passport';
import { Strategy as LocalStrategy } from 'passport-local';

import { findUserById } from '@/controllers/user';
import {
  authenticatePassword,
  rememberBrowser,
} from '@/storage/teams/allTeams';
import { TooManyPasswordChecksError } from '@/storage/teams/passwords';
import { TooManyFailedSignInsError } from '@/storage/teams/signInLimits';

import logger from './logger';
import { browserCookie, callerOf } from './signInCaller';

// The number is kept beside what passport stores, because an earlier release
// expects to find only the id there.
passport.serializeUser(function (
  req: Request,
  user: Express.User,
  done: (error: unknown, id?: unknown) => void,
) {
  req.session.sessionVersion = user.sessionVersion ?? 0;
  done(null, user._id);
});

passport.deserializeUser(function (req: Request, id: string, done) {
  void findUserById(id)
    .then(user => {
      if (user == null) {
        return done(null, false);
      }
      // Neither has a number when both are from an earlier release.
      if ((req.session.sessionVersion ?? 0) !== (user.sessionVersion ?? 0)) {
        return done(null, false);
      }
      done(null, user);
    })
    .catch(done);
});

passport.use(
  new LocalStrategy(
    {
      usernameField: 'email',
      passReqToCallback: true,
    },
    async function (req, username, password, done) {
      try {
        const { user, error } = await authenticatePassword(
          username,
          password,
          callerOf(req),
        );
        if (error) {
          logger.info({
            message: `Login for "${username}" failed, ${error}"`,
            type: 'user_login',
            authType: 'password',
          });
        }
        if (user && req.res)
          await rememberBrowser(user.email, browserCookie(req, req.res));
        return done(null, user, error);
      } catch (err) {
        // Counted where it is answered. A line for each would be a load itself.
        if (err instanceof TooManyPasswordChecksError) return done(err);
        // Logged once for each period, where it is counted.
        if (err instanceof TooManyFailedSignInsError)
          return done(null, false, err);
        logger.error({ err, username }, 'Login failed with error');
        return done(err);
      }
    },
  ),
);

export default passport;
