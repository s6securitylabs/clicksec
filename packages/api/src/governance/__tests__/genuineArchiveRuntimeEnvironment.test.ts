import { genuineArchiveRuntimeEnvironment } from '@/testSupport/genuineArchiveRuntimeEnvironment';

const fixture = {
  mongoUri: 'mongodb://127.0.0.1:38001/owned?replicaSet=archiveProof',
  configuration: {
    enabled: true as const,
    clickhouseUrl: 'http://127.0.0.1:38002',
    clickhouseUser: 'owned_reader',
    clickhousePassword: 'owned-clickhouse-secret',
    storageEndpoint: 'http://127.0.0.1:38003',
    storageBucket: 'owned-bucket',
    storageAccessKey: 'owned-access-key',
    storageSecretKey: 'owned-storage-secret',
    staleAfterMs: 30000,
    observationPrecisionMs: 1000,
  },
  environment: {
    CLICKSEC_MANAGED_PROVISIONING_ENABLED: 'true',
    CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE: '/tmp/owned/managed-admin.json',
    CLICKSEC_MANAGED_TENANT_BINDINGS_FILE: '/tmp/owned/registry.json',
    CLICKSEC_ARCHIVE_COHORT_SECRET: 'owned-cohort-secret',
    CLICKSEC_LAKE_STORAGE_ENDPOINT: 'https://unowned.invalid',
    CLICKSEC_LAKE_STORAGE_SECRET_KEY: 'unowned-descriptor-value',
    CLICKSEC_LAKE_CLICKHOUSE_PASSWORD: 'unowned-clickhouse-value',
  },
};
const options = {
  apiPort: 38010,
  appPort: 38011,
  opampPort: 38012,
  sessionSecret: '4cab8561-b465-4c48-9077-700161968fc6',
  relayEndpoint: 'http://127.0.0.1:38013',
};

it('derives all physical authority from the validated fixture and owned relay, excluding inherited native and reader overrides', () => {
  const env = genuineArchiveRuntimeEnvironment(fixture, options, {
    PATH: '/usr/bin',
    CLICKSEC_LAKE_CATALOG_URL: 'https://unowned.invalid',
    CLICKSEC_NATIVE_ARCHIVE_PROVIDERS_PATH: '/tmp/unowned-provider',
    CLICKSEC_MANAGED_READ_ENABLED: 'true',
    MONGO_URI: 'mongodb://unowned.invalid/db',
    CLICKSEC_LAKE_STORAGE_SECRET_KEY: 'unowned-inherited-secret',
    EXPRESS_SESSION_SECRET: 'unowned-session',
  });
  expect(env).toMatchObject({
    PATH: '/usr/bin',
    NODE_ENV: 'test',
    MONGO_URI: fixture.mongoUri,
    EXPRESS_SESSION_SECRET: options.sessionSecret,
    PORT: String(options.apiPort),
    OPAMP_PORT: String(options.opampPort),
    FRONTEND_URL: `http://127.0.0.1:${options.appPort}`,
    CLICKSEC_ARCHIVE_WORKER_ENABLED: 'true',
    CLICKSEC_LAKE_STORAGE_ENDPOINT: options.relayEndpoint,
    CLICKSEC_LAKE_STORAGE_SECRET_KEY: fixture.configuration.storageSecretKey,
    CLICKSEC_LAKE_CLICKHOUSE_PASSWORD: fixture.configuration.clickhousePassword,
    CLICKSEC_LAKE_STORAGE_BUCKET: fixture.configuration.storageBucket,
    CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE:
      fixture.environment.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE,
  });
  expect(env).not.toHaveProperty('CLICKSEC_LAKE_CATALOG_URL');
  expect(env).not.toHaveProperty('CLICKSEC_NATIVE_ARCHIVE_PROVIDERS_PATH');
  expect(env).not.toHaveProperty('CLICKSEC_MANAGED_READ_ENABLED');
});

it.each([
  { relayEndpoint: 'https://unowned.invalid' },
  { relayEndpoint: 'http://127.0.0.1:38013/?token=private' },
  { relayEndpoint: 'http://credential@127.0.0.1:38013' },
  { appPort: options.apiPort },
  { opampPort: 0 },
  { sessionSecret: 'unowned-session' },
])(
  'refuses an invalid process or relay boundary without exposing authority',
  changed => {
    expect(() =>
      genuineArchiveRuntimeEnvironment(fixture, { ...options, ...changed }, {}),
    ).toThrow('Owned mature archive process boundary required');
  },
);
