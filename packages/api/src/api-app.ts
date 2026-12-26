import compression from 'compression';
import express from 'express';
import session from 'express-session';
import onHeaders from 'on-headers';

import coreStorageRouter from '@/routers/api/coreStorage';
import { createSessionStore } from '@/storage/teams/allTeams';
import { scrubThreatIntelTrace } from '@/threatIntel/tracing';

import * as config from './config';
import mcpRouter from './mcp/app';
import { isUserAuthenticated } from './middleware/auth';
import { readBodies } from './middleware/bodyLimits';
import defaultCors from './middleware/cors';
import { appErrorHandler } from './middleware/error';
import { supportedProfile } from './middleware/supportedProfile';
import { limitUnknownCallers } from './requestLimit';
import routers from './routers/api';
import clickhouseProxyRouter from './routers/api/clickhouseProxy';
import connectionsRouter from './routers/api/connections';
import favoritesRouter from './routers/api/favorites';
import governanceRouter from './routers/api/governance';
import iacRouter from './routers/api/iac';
import pinnedFiltersRouter from './routers/api/pinnedFilters';
import savedSearchRouter from './routers/api/savedSearch';
import sourcesRouter from './routers/api/sources';
import externalRoutersV2 from './routers/external-api/v2';
import logger, { expressLogger } from './utils/logger';
import passport from './utils/passport';
import { hideRequestBodyFromTrace } from './utils/webhookTracing';

const app: express.Application = express();
app.use('/api/v2/threat-intel', scrubThreatIntelTrace);
// Must run before the body parsers below.
app.use(
  [
    '/webhooks',
    '/api/v2/webhooks',
    '/mcp',
    // These carry a password.
    '/login/password',
    '/register/password',
    '/team/setup',
    '/me/password',
  ],
  hideRequestBodyFromTrace,
);

const sess: session.SessionOptions & { cookie: session.CookieOptions } = {
  // Use a slot-specific cookie name in dev so multiple worktrees on localhost
  // don't overwrite each other's session cookies.
  ...(config.IS_DEV && process.env.HDX_DEV_SLOT
    ? { name: `connect.sid.${process.env.HDX_DEV_SLOT}` }
    : {}),
  resave: false,
  saveUninitialized: false,
  secret: config.EXPRESS_SESSION_SECRET,
  cookie: {
    secure: false,
    sameSite: 'lax',
    maxAge: 1000 * 60 * 60 * 24 * 30, // 30 days
  },
  rolling: true,
  store: createSessionStore(),
};

app.set('trust proxy', 1);
if (!config.IS_CI && config.FRONTEND_URL) {
  const feUrl = new URL(config.FRONTEND_URL);
  sess.cookie.domain = feUrl.hostname;
  if (feUrl.protocol === 'https:') {
    sess.cookie.secure = true;
  }
}

app.disable('x-powered-by');
app.use(compression());
app.use(session(sess));

if (!config.IS_LOCAL_APP_MODE) {
  app.use(passport.initialize());
  app.use(passport.session());
}

// Needs the session, and must run before the request log.
app.use(limitUnknownCallers());

if (!config.IS_CI) {
  app.use(expressLogger);
}
// Allows timing data from frontend package
// see: https://github.com/expressjs/cors/issues/102
app.use(function (req, res, next) {
  onHeaders(res, function () {
    const allowOrigin = res.getHeader('Access-Control-Allow-Origin');
    if (allowOrigin) {
      res.setHeader('Timing-Allow-Origin', allowOrigin);
    }
  });
  next();
});
app.use(defaultCors);
// Needs the session, and must run before anything that looks at the body.
app.use(readBodies());
app.use(
  supportedProfile(
    config.SUPPORTED_PROFILE,
    config.EVALUATION_PREVIEW,
    config.COLLECTION_ENABLED,
    config.FLEET_CONFIG_ENABLED,
    config.DETECTION_HISTORY_ENABLED,
    config.CASE_FINDINGS_ENABLED,
  ),
);

// ---------------------------------------------------------------------
// ----------------------- Internal Routers ----------------------------
// ---------------------------------------------------------------------
// PUBLIC ROUTES
app.use('/', routers.rootRouter);

// SELF-AUTHENTICATED ROUTES (validated via access key, not session middleware)
app.use('/mcp', mcpRouter);

// PRIVATE ROUTES
app.use('/agents', routers.agentsRouter);
app.use('/ai', isUserAuthenticated, routers.aiRouter);
app.use('/alerts', isUserAuthenticated, routers.alertsRouter);
app.use('/detections', isUserAuthenticated, routers.detectionsRouter);
app.use('/cases', isUserAuthenticated, routers.casesRouter);
app.use('/governance', isUserAuthenticated, governanceRouter);
app.use('/storage', isUserAuthenticated, coreStorageRouter);
app.use('/dashboards', isUserAuthenticated, routers.dashboardRouter);
app.use('/fleet-config', routers.fleetConfigRouter);
app.use('/me', isUserAuthenticated, routers.meRouter);
app.use('/team', isUserAuthenticated, routers.teamRouter);
app.use('/webhooks', isUserAuthenticated, routers.webhooksRouter);
app.use('/email-channels', isUserAuthenticated, routers.emailChannelsRouter);
app.use(
  '/suppression-rules',
  isUserAuthenticated,
  routers.suppressionRulesRouter,
);
app.use('/connections', isUserAuthenticated, connectionsRouter);
app.use('/sources', isUserAuthenticated, sourcesRouter);
app.use('/saved-search', isUserAuthenticated, savedSearchRouter);
app.use('/favorites', isUserAuthenticated, favoritesRouter);
app.use('/pinned-filters', isUserAuthenticated, pinnedFiltersRouter);
app.use('/pipelines', isUserAuthenticated, routers.pipelinesRouter);
app.use('/clickhouse-proxy', isUserAuthenticated, clickhouseProxyRouter);
app.use('/iac', isUserAuthenticated, iacRouter);
if (config.IS_PROMQL_ENABLED) {
  app.use('/v1/prometheus', isUserAuthenticated, routers.prometheusRouter);
}
// ---------------------------------------------------------------------

// TODO: Separate external API routers from internal routers
// ---------------------------------------------------------------------
// ----------------------- External Routers ----------------------------
// ---------------------------------------------------------------------
// API v2
// Only initialize Swagger in development or if explicitly enabled
if (
  process.env.NODE_ENV !== 'production' &&
  process.env.ENABLE_SWAGGER === 'true'
) {
  // Will require a refactor to ESM to use import statements
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { setupSwagger } = require('./utils/swagger');
  setupSwagger(app);
  logger.info('Swagger UI setup and available at /api/v2/docs');
}

app.use('/api/v2', externalRoutersV2);

// error handling
app.use(appErrorHandler);

export default app;
