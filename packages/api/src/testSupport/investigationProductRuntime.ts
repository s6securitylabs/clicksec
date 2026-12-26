import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import { availablePort } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { investigationApiProcess } from '@/testSupport/investigationApiProcess';
import { readManagedSchemaSeed } from '@/testSupport/ownedFileFixture';
import type * as SecretStore from '@/testSupport/secretStore';

/** Disposable native storage plus the actual API entrypoint. Browser acceptance
 * supplies real session cookies; no route or authentication seam is replaced. */
export async function createInvestigationProductRuntime(packagedApi = false) {
  const fixture = await createArchiveLiveFixture();
  try {
    return await startRuntime(fixture, packagedApi);
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

async function startRuntime(
  fixture: Awaited<ReturnType<typeof createArchiveLiveFixture>>,
  packagedApi: boolean,
) {
  const [apiPort, appPort, opampPort] = await Promise.all([
    availablePort(),
    availablePort(),
    availablePort(),
  ]);
  const seed = fixture.files.path('managed-seed');
  await fixture.files.mkdir(seed, { mode: 0o700 });
  for (const file of [
    '00002_otel_logs.sql',
    '00003_otel_metrics.sql',
    '00004_hyperdx_sessions.sql',
    '00005_otel_traces.sql',
    '00009_clicksec_event_dedup.sql',
    '00012_clicksec_archive_receipts.sql',
  ])
    await fixture.files.write(
      fixture.files.path(`managed-seed/${file}`),
      await readManagedSchemaSeed(file),
      { mode: 0o600 },
    );
  const configFile = fixture.files.path('managed-admin.json');
  await fixture.files.write(
    configFile,
    JSON.stringify({
      version: 1,
      host: fixture.configuration.clickhouseUrl,
      endpoint: fixture.tcpEndpoint,
      username: fixture.configuration.clickhouseUser,
      password: fixture.configuration.clickhousePassword,
      schemaDirectory: seed,
      filesystem: 'local-posix',
    }),
    { mode: 0o600 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    HDX_PREVIEW_INLINE_API: 'false',
    IS_LOCAL_APP_MODE: 'false',
    CI: 'true',
    NX_DAEMON: 'false',
    PORT: String(apiPort),
    OPAMP_PORT: String(opampPort),
    MONGO_URI: fixture.mongoUri,
    EXPRESS_SESSION_SECRET: randomUUID(),
    FRONTEND_URL: `http://127.0.0.1:${appPort}`,
    WEBHOOK_HOSTNAME_ALLOWLIST: '127.0.0.1',
    CLICKSEC_MANAGED_PROVISIONING_ENABLED: 'true',
    CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE: configFile,
    CLICKSEC_MANAGED_TENANT_BINDINGS_FILE: fixture.files.path('registry.json'),
    CLICKSEC_ARCHIVE_WORKER_ENABLED: 'true',
    CLICKSEC_LAKE_READER_ENABLED: 'true',
    CLICKSEC_ARCHIVE_COHORT_SECRET: randomUUID().replaceAll('-', '').repeat(2),
    CLICKSEC_LAKE_CLICKHOUSE_URL: fixture.configuration.clickhouseUrl,
    CLICKSEC_LAKE_CLICKHOUSE_USER: fixture.configuration.clickhouseUser,
    CLICKSEC_LAKE_CLICKHOUSE_PASSWORD: fixture.configuration.clickhousePassword,
    CLICKSEC_LAKE_STORAGE_ENDPOINT: fixture.configuration.storageEndpoint,
    CLICKSEC_LAKE_STORAGE_BUCKET: fixture.configuration.storageBucket,
    CLICKSEC_LAKE_STORAGE_ACCESS_KEY: fixture.configuration.storageAccessKey,
    CLICKSEC_LAKE_STORAGE_SECRET_KEY: fixture.configuration.storageSecretKey,
    CLICKSEC_REPLAY_WORKER_ENABLED: 'false',
  };
  delete env.CLICKSEC_LAKE_CATALOG_URL;
  delete env.CLICKSEC_LAKE_WAREHOUSE_ID;
  delete env.CLICKSEC_MANAGED_READ_ENABLED;
  delete env.CLICKSEC_MANAGED_READ_BINDINGS_FILE;
  delete env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE;
  delete process.env.CLICKSEC_LAKE_CATALOG_URL;
  delete process.env.CLICKSEC_LAKE_WAREHOUSE_ID;
  delete process.env.CLICKSEC_MANAGED_READ_ENABLED;
  delete process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE;
  delete process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE;
  // Without the `age` program the API has no keys in a test, and then no webhook
  // can be saved. This process sends the messages, so it needs the same keys.
  env.TEST_KEYSTORE_ROOT = fixture.files.path('keystore');
  Object.assign(process.env, env);
  // Only now, because it loads modules that read these settings.
  const { ensureTestSecretStore }: typeof SecretStore =
    createRequire(__filename)('./secretStore');
  await ensureTestSecretStore();
  const api = investigationApiProcess(env, apiPort, packagedApi);
  let cleanup: Promise<void> | undefined;
  const close = () => (cleanup ??= api.stop().then(() => fixture.close()));
  try {
    await api.start();
    return {
      fixture,
      apiPort,
      appPort,
      opampPort,
      close,
      crashApi: api.crash,
      restartApi: api.start,
    };
  } catch (error) {
    await api.stop();
    throw error;
  }
}
