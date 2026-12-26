import { OidcIdentityError, resolveOidcIdentity } from '@/auth/oidcIdentity';
import * as config from '@/config';
import {
  findUserByOidcIdentity,
  linkUserOidcIdentityByEmail,
} from '@/controllers/user';
import {
  getCounter,
  getStaticFeatureFlags,
  setBusinessContext,
} from '@/utils/instrumentation';
import logger from '@/utils/logger';
import passport from '@/utils/passport';

export const OIDC_STRATEGY_NAME = 'clicksec-oidc';

const oidcLogins = getCounter('hyperdx.auth.oidc_logins', {
  description: 'Count of OIDC login outcomes.',
  unit: '{login}',
});

let configurationPromise: Promise<boolean> | undefined;

async function configure(): Promise<boolean> {
  if (!config.OIDC_ENABLED) return false;

  const [client, passportClient] = await Promise.all([
    import('openid-client'),
    import('openid-client/passport'),
  ]);
  const discovered = await client.discovery(
    new URL(config.OIDC_ISSUER_URL),
    config.OIDC_CLIENT_ID,
    config.OIDC_CLIENT_SECRET,
    undefined,
    config.OIDC_ALLOW_INSECURE_ISSUER
      ? { execute: [client.allowInsecureRequests] }
      : undefined,
  );

  passport.use(
    OIDC_STRATEGY_NAME,
    new passportClient.Strategy(
      {
        callbackURL: config.OIDC_CALLBACK_URL,
        config: discovered,
        name: OIDC_STRATEGY_NAME,
        scope: 'openid profile email',
      },
      async (tokens, done) => {
        try {
          const claims = tokens.claims();
          if (claims == null) {
            throw new OidcIdentityError('missing_subject');
          }
          const user = await resolveOidcIdentity(claims, {
            bootstrapEmail: config.OIDC_BOOTSTRAP_EMAIL,
            findByIdentity: async (issuer, subject) =>
              findUserByOidcIdentity(issuer, subject),
            linkByEmail: async input => linkUserOidcIdentityByEmail(input),
          });

          setBusinessContext({
            teamId: user.team?.toString(),
            userId: user._id?.toString(),
            email: user.email,
            'auth.type': 'oidc',
            ...getStaticFeatureFlags(),
          });
          oidcLogins.add(1, { outcome: 'success' });
          logger.info(
            {
              authType: 'oidc',
              oidcIssuer: claims.iss,
              teamId: user.team?.toString(),
              userId: user._id?.toString(),
            },
            'OIDC login succeeded',
          );
          done(null, user);
        } catch (error) {
          if (error instanceof OidcIdentityError) {
            oidcLogins.add(1, { outcome: error.code });
            logger.warn(
              { authType: 'oidc', reason: error.code },
              'OIDC login refused',
            );
            return done(null, false, { message: error.code });
          }
          oidcLogins.add(1, { outcome: 'error' });
          logger.error({ err: error }, 'OIDC login failed');
          done(error);
        }
      },
    ),
  );
  logger.info(
    { issuer: config.OIDC_ISSUER_URL, provider: config.OIDC_PROVIDER_NAME },
    'OIDC authentication configured',
  );
  return true;
}

export function configureOidcAuthentication(): Promise<boolean> {
  configurationPromise ??= configure().catch(error => {
    configurationPromise = undefined;
    throw error;
  });
  return configurationPromise;
}
