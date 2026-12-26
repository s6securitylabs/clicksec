import { parseThreatIntelConfig } from '@/threatIntel/config';

const env = process.env;

export const THREAT_INTEL = parseThreatIntelConfig(env);

export const SUPPORTED_PROFILE = env.CLICKSEC_SUPPORTED_PROFILE ?? '';
if (SUPPORTED_PROFILE && SUPPORTED_PROFILE !== 'single-node')
  throw new Error('Unknown ClickSec supported profile');
export const EVALUATION_PREVIEW = env.CLICKSEC_EVALUATION_PREVIEW === 'true';
export const COLLECTION_ENABLED = env.CLICKSEC_COLLECTION_ENABLED === 'true';
export const FLEET_CONFIG_ENABLED =
  env.CLICKSEC_FLEET_CONFIG_ENABLED === 'true';
export const DETECTION_HISTORY_ENABLED =
  env.CLICKSEC_DETECTION_HISTORY_ENABLED === 'true';
export const CASE_FINDINGS_ENABLED =
  env.CLICKSEC_CASE_FINDINGS_ENABLED === 'true';
export const CASE_MODE =
  SUPPORTED_PROFILE !== 'single-node'
    ? 'full'
    : CASE_FINDINGS_ENABLED
      ? 'hot-evidence'
      : 'unavailable';
if (
  CASE_FINDINGS_ENABLED &&
  (SUPPORTED_PROFILE !== 'single-node' ||
    !EVALUATION_PREVIEW ||
    !COLLECTION_ENABLED ||
    !DETECTION_HISTORY_ENABLED)
)
  throw new Error('Case findings require the protected detection profile');
if (
  DETECTION_HISTORY_ENABLED &&
  (SUPPORTED_PROFILE !== 'single-node' ||
    !EVALUATION_PREVIEW ||
    !COLLECTION_ENABLED)
)
  throw new Error(
    'Detection history requires the protected collection profile',
  );
if (
  FLEET_CONFIG_ENABLED &&
  (SUPPORTED_PROFILE !== 'single-node' ||
    !EVALUATION_PREVIEW ||
    !COLLECTION_ENABLED)
)
  throw new Error(
    'Fleet configuration requires the protected collection profile',
  );
if (EVALUATION_PREVIEW && SUPPORTED_PROFILE !== 'single-node')
  throw new Error(
    'Evaluation preview requires the protected single-node profile',
  );
if (
  COLLECTION_ENABLED &&
  (!EVALUATION_PREVIEW || SUPPORTED_PROFILE !== 'single-node')
)
  throw new Error(
    'Collection requires the protected single-node preview profile',
  );
if (
  SUPPORTED_PROFILE === 'single-node' &&
  Object.entries(env).some(
    ([key, value]) =>
      /^CLICKSEC_(?:LAKE_|REPLAY_|MANAGED_|ARCHIVE_|NATIVE_)/.test(key) &&
      value !== undefined &&
      value !== '' &&
      !(key.endsWith('_ENABLED') && value === 'false'),
  )
)
  throw new Error(
    'Advanced workers are unavailable in the single-node profile',
  );

// DEFAULTS
const DEFAULT_APP_TYPE = 'api';
const DEFAULT_EXPRESS_SESSION = 'hyperdx is cool 👋';
const DEFAULT_FRONTEND_URL = env.HYPERDX_APP_PORT
  ? `http://localhost:${env.HYPERDX_APP_PORT}`
  : '';

export const NODE_ENV = env.NODE_ENV as string;

export const APP_TYPE = (env.APP_TYPE || DEFAULT_APP_TYPE) as
  | 'api'
  | 'scheduled-task';
export const CODE_VERSION = env.CODE_VERSION ?? '';
export const EXPRESS_SESSION_SECRET = (env.EXPRESS_SESSION_SECRET ||
  DEFAULT_EXPRESS_SESSION) as string;
export const FRONTEND_URL = (env.FRONTEND_URL ||
  DEFAULT_FRONTEND_URL) as string;
const HYPERDX_IMAGE = env.HYPERDX_IMAGE;
export const IS_APP_IMAGE = HYPERDX_IMAGE === 'hyperdx';
export const IS_ALL_IN_ONE_IMAGE = HYPERDX_IMAGE === 'all-in-one-auth';
export const IS_LOCAL_IMAGE = HYPERDX_IMAGE === 'all-in-one-noauth';
// On Vercel preview deployments the API is inlined into the Next.js app and
// shares its origin, so we emit relative redirects (FRONTEND_URL there points
// at the production host). Everywhere else the API and app run on separate
// hosts, so absolute URLs anchored at FRONTEND_URL are required.
export const IS_INLINE_API = env.HDX_PREVIEW_INLINE_API === 'true';
export const FRONTEND_REDIRECT_BASE = IS_INLINE_API ? '' : FRONTEND_URL;

const oidcRequiredSettings = {
  callbackUrl: env.OIDC_CALLBACK_URL,
  clientId: env.OIDC_CLIENT_ID,
  clientSecret: env.OIDC_CLIENT_SECRET,
  issuerUrl: env.OIDC_ISSUER_URL,
};
const oidcConfiguredCount = Object.values(oidcRequiredSettings).filter(
  value => value != null && value.length > 0,
).length;
if (
  oidcConfiguredCount > 0 &&
  oidcConfiguredCount !== Object.keys(oidcRequiredSettings).length
) {
  throw new Error(
    'OIDC configuration is incomplete; set OIDC_ISSUER_URL, OIDC_CLIENT_ID, ' +
      'OIDC_CLIENT_SECRET and OIDC_CALLBACK_URL together',
  );
}
export const OIDC_ENABLED = oidcConfiguredCount > 0;
export const OIDC_ISSUER_URL = oidcRequiredSettings.issuerUrl ?? '';
export const OIDC_CLIENT_ID = oidcRequiredSettings.clientId ?? '';
export const OIDC_CLIENT_SECRET = oidcRequiredSettings.clientSecret ?? '';
export const OIDC_CALLBACK_URL = oidcRequiredSettings.callbackUrl ?? '';
export const OIDC_BOOTSTRAP_EMAIL = env.OIDC_BOOTSTRAP_EMAIL?.toLowerCase();
export const OIDC_PROVIDER_NAME = env.OIDC_PROVIDER_NAME || 'Keycloak';
export const OIDC_ALLOW_INSECURE_ISSUER =
  env.OIDC_ALLOW_INSECURE_ISSUER === 'true';
export const INGESTION_API_KEY = env.INGESTION_API_KEY ?? '';
// Opt-in: emit the contrib `datadogreceiver` on the collector so a
// Datadog Agent can ship APM traces (DD trace API -> OTLP -> ClickHouse).
// Off by default because the receiver has no per-team bearer-token auth like
// `otlp/hyperdx`, so enabling it opens an unauthenticated ingest port (:8126).
export const ENABLE_DATADOG_RECEIVER = env.ENABLE_DATADOG_RECEIVER === 'true';
export const HYPERDX_API_KEY = env.HYPERDX_API_KEY as string;
export const HYPERDX_LOG_LEVEL = env.HYPERDX_LOG_LEVEL as string;
export const IS_CI = NODE_ENV === 'test';
export const IS_DEV = NODE_ENV === 'development';
/** Not set, or set to the value that everyone can read here. */
export const SESSION_SECRET_MISSING =
  EXPRESS_SESSION_SECRET === DEFAULT_EXPRESS_SESSION && !(IS_CI || IS_DEV);
export const IS_PROD = NODE_ENV === 'production';
// The MongoDB driver lets a false DNS answer send this form to another server
// (CVE-2026-126837). Versions with the repair need a newer mongoose than ours.
if (/^\s*mongodb\+srv:/i.test(env.MONGO_URI ?? ''))
  throw new Error(
    'MONGO_URI starts with mongodb+srv://, which ClickSec does not accept for security reasons. Use the mongodb:// form, with the names of the servers.',
  );
export const MONGO_URI = env.MONGO_URI;
export const OTEL_SERVICE_NAME = env.OTEL_SERVICE_NAME as string;
export const PORT = Number.parseInt(env.PORT as string);
export const OPAMP_PORT = Number.parseInt(env.OPAMP_PORT as string);

/** A wrong value must neither remove a limit nor refuse everyone. */
function limitFrom(name: string, fallback: number): number {
  const value = env[name]?.trim();
  if (!value) return fallback;
  if (/^[1-9]\d{0,8}$/.test(value)) return Number(value);
  // The logger needs this file, so it cannot be used here.
  console.warn(
    `${name} must be a whole number above 0. Using ${fallback} instead.`,
  );
  return fallback;
}
/**
 * How many proxies of your own stand in front of ClickSec, each of which adds
 * its caller to X-Forwarded-For. 0: that header is not believed.
 */
export const TRUSTED_PROXIES = /^\d$/.test(
  env.CLICKSEC_TRUSTED_PROXIES?.trim() ?? '',
)
  ? Number(env.CLICKSEC_TRUSTED_PROXIES)
  : 0;
/** How many requests the API works on at once. */
export const MAX_REQUESTS = limitFrom('CLICKSEC_API_MAX_REQUESTS', 1000);
/** How many of those may come from callers who are not signed in. */
export const MAX_UNKNOWN_REQUESTS = limitFrom(
  'CLICKSEC_API_MAX_UNKNOWN_REQUESTS',
  Math.min(200, Math.ceil(MAX_REQUESTS / 5)),
);
/** How many connections to the API may be open, busy or not. */
export const MAX_CONNECTIONS = limitFrom(
  'CLICKSEC_API_MAX_CONNECTIONS',
  Math.max(2000, MAX_REQUESTS * 2),
);

/** Queries that one person can run at once, over all windows and keys. */
export const QUERY_PLACES_PER_PERSON = limitFrom(
  'CLICKSEC_QUERY_PLACES_PER_PERSON',
  16,
);
/** The same for all people together, for each ClickHouse. It takes 100 by
 * default; the rest is for alerts and Collectors. */
export const QUERY_PLACES = limitFrom('CLICKSEC_QUERY_PLACES', 60);
/** How many more queries of all people together may wait, and how long. The web
 * app passes on at most 256 requests at a time, and other pages need some. */
export const QUERY_WAITING = limitFrom('CLICKSEC_QUERY_WAITING', 120);
export const QUERY_WAIT_SECONDS = limitFrom('CLICKSEC_QUERY_WAIT_SECONDS', 180);
/** ClickHouse refuses a person's query when it runs this many already. It counts
 * everything, also what other copies of the API sent. */
export const QUERY_MAX_RUNNING = limitFrom('CLICKSEC_QUERY_MAX_RUNNING', 80);
/** How long a query may take when nothing else is set. */
export const QUERY_SECONDS = limitFrom('CLICKSEC_QUERY_SECONDS', 300);
/** How long it may take when the query or its source asks for more. */
export const QUERY_MAX_SECONDS = limitFrom('CLICKSEC_QUERY_MAX_SECONDS', 3600);
/** As in docker/clickhouse/local/users.xml. */
export const QUERY_MAX_MEMORY_GB = limitFrom(
  'CLICKSEC_QUERY_MAX_MEMORY_GB',
  10,
);

/**
 * Keeps passwords in the form that releases before #98 can read, so that people
 * can still sign in after going back to one. Off: new hashes are stronger.
 */
export const KEEP_OLD_PASSWORD_HASHES =
  env.CLICKSEC_KEEP_OLD_PASSWORD_HASHES?.trim().toLowerCase() === 'true';

export const WEBHOOK_HOSTNAME_ALLOWLIST = env.WEBHOOK_HOSTNAME_ALLOWLIST ?? '';
export const PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST =
  env.PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST ?? '';
export const RUN_SCHEDULED_TASKS_EXTERNALLY =
  env.RUN_SCHEDULED_TASKS_EXTERNALLY === 'true';

// Only for single container local deployments, disable authentication
export const IS_LOCAL_APP_MODE =
  env.IS_LOCAL_APP_MODE === 'DANGEROUSLY_is_local_app_mode💀';

// Only used to bootstrap empty instances
export const DEFAULT_CONNECTIONS = env.DEFAULT_CONNECTIONS;
export const DEFAULT_SOURCES = env.DEFAULT_SOURCES;

export const IS_PROMQL_ENABLED = env.ENABLE_PROMQL === 'true';

// Server-owned ClickHouse connection for threat intelligence, and CI fixtures.
export const CLICKHOUSE_HOST = env.CLICKHOUSE_HOST as string;
export const CLICKHOUSE_USER = env.CLICKHOUSE_USER as string;
export const CLICKHOUSE_PASSWORD = env.CLICKHOUSE_PASSWORD as string;

// AI Assistant
// Provider-agnostic configuration (preferred)
export const AI_PROVIDER = env.AI_PROVIDER as string; // 'anthropic' | 'openai'
export const AI_API_KEY = env.AI_API_KEY as string;
export const AI_BASE_URL = env.AI_BASE_URL as string;
export const AI_MODEL_NAME = env.AI_MODEL_NAME as string;
export const AI_REQUEST_HEADERS = env.AI_REQUEST_HEADERS as string;

// Legacy Anthropic-specific configuration (backward compatibility)
export const ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY as string;
