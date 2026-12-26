import { z } from 'zod';

import type { GenuineArchiveAgeFixture } from '@/testSupport/genuineArchiveAgeFixture';

const port = z.number().int().min(1).max(65535);
const boundary = z
  .strictObject({
    apiPort: port,
    appPort: port,
    opampPort: port,
    sessionSecret: z.string().uuid(),
    relayEndpoint: z
      .string()
      .url()
      .refine(value => {
        const endpoint = new URL(value);
        return (
          endpoint.protocol === 'http:' &&
          endpoint.hostname === '127.0.0.1' &&
          Number(endpoint.port) > 0 &&
          Number(endpoint.port) <= 65535 &&
          endpoint.pathname === '/' &&
          !endpoint.username &&
          !endpoint.password &&
          !endpoint.search &&
          !endpoint.hash
        );
      }),
  })
  .refine(
    value =>
      new Set([
        value.apiPort,
        value.appPort,
        value.opampPort,
        Number(new URL(value.relayEndpoint).port),
      ]).size === 4,
  );

/** Test-only process setup after private ownership/elapsed-time validation.
 * Endpoint substitution only injects a real transport failure; normal admission
 * must independently observe the original storage clocks and bucket controls.
 */
export function genuineArchiveRuntimeEnvironment(
  fixture: Pick<
    GenuineArchiveAgeFixture,
    'configuration' | 'mongoUri' | 'environment'
  >,
  options: z.infer<typeof boundary>,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  let owned: z.infer<typeof boundary>;
  try {
    owned = boundary.parse(options);
  } catch {
    throw new Error('Owned mature archive process boundary required');
  }
  const configuration = fixture.configuration;
  return {
    ...Object.fromEntries(
      Object.entries(base).filter(([key]) => !key.startsWith('CLICKSEC_')),
    ),
    NODE_ENV: 'test',
    HDX_PREVIEW_INLINE_API: 'false',
    IS_LOCAL_APP_MODE: 'false',
    CI: 'true',
    NX_DAEMON: 'false',
    PORT: String(owned.apiPort),
    OPAMP_PORT: String(owned.opampPort),
    MONGO_URI: fixture.mongoUri,
    EXPRESS_SESSION_SECRET: owned.sessionSecret,
    FRONTEND_URL: `http://127.0.0.1:${owned.appPort}`,
    DISABLED_AUTH_METHODS: 'google,saml',
    PIPELINE_DESTINATION_HOSTNAME_ALLOWLIST: '127.0.0.1',
    CLICKSEC_MANAGED_PROVISIONING_ENABLED: 'true',
    CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE:
      fixture.environment.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE,
    CLICKSEC_MANAGED_TENANT_BINDINGS_FILE:
      fixture.environment.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE,
    CLICKSEC_ARCHIVE_COHORT_SECRET:
      fixture.environment.CLICKSEC_ARCHIVE_COHORT_SECRET,
    CLICKSEC_ARCHIVE_WORKER_ENABLED: 'true',
    CLICKSEC_LAKE_READER_ENABLED: 'true',
    CLICKSEC_LAKE_CLICKHOUSE_URL: configuration.clickhouseUrl,
    CLICKSEC_LAKE_CLICKHOUSE_USER: configuration.clickhouseUser,
    CLICKSEC_LAKE_CLICKHOUSE_PASSWORD: configuration.clickhousePassword,
    CLICKSEC_LAKE_STORAGE_ENDPOINT: owned.relayEndpoint,
    CLICKSEC_LAKE_STORAGE_BUCKET: configuration.storageBucket,
    CLICKSEC_LAKE_STORAGE_ACCESS_KEY: configuration.storageAccessKey,
    CLICKSEC_LAKE_STORAGE_SECRET_KEY: configuration.storageSecretKey,
    CLICKSEC_REPLAY_WORKER_ENABLED: 'false',
  };
}
