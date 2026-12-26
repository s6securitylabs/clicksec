import { loadGenuineArchiveAgeFixture } from '@/testSupport/genuineArchiveAgeFixture';

const directory = '/tmp/clicksec-native-archive-OwnedProof';
const prefix = 'clicksec-archive-12345-1234abcd';
const eligibleAfter = '2026-10-07T22:15:32.000Z';
const locator = {
  descriptorPath: `${directory}/genuine-age-descriptor.json`,
  directory,
  eligibleAfter,
  containers: {
    hot: `${prefix}-ch`,
    storage: `${prefix}-s3`,
    mongo: `${prefix}-mongo`,
  },
};
const descriptor = {
  ...locator,
  descriptorPath: undefined,
  version: 'clicksec.genuine-age-fixture.v1',
  configuration: {
    enabled: true,
    clickhouseUrl: 'http://127.0.0.1:12345',
    clickhouseUser: 'proof',
    clickhousePassword: 'fixture-password',
    storageEndpoint: 'http://127.0.0.1:12346',
    storageBucket: 'fixture-bucket',
    storageAccessKey: 'fixture-key',
    storageSecretKey: 'fixture-secret',
    staleAfterMs: 30000,
    observationPrecisionMs: 1000,
  },
  mongoUri: `mongodb://127.0.0.1:12347/${prefix}?replicaSet=archiveProof`,
  teamId: 'a'.repeat(24),
  actor: { userId: 'b'.repeat(24), email: 'fixture@example.test' },
  pipelineId: 'c'.repeat(24),
  destinationId: '70000000-0000-4000-8000-000000000011',
  manifests: [
    'otel_logs',
    'otel_traces',
    'otel_metrics_gauge',
    'otel_metrics_sum',
    'otel_metrics_histogram',
    'otel_metrics_exponential_histogram',
    'otel_metrics_summary',
  ].map((table, index) => ({
    table,
    manifestId: `70000000-0000-4000-8000-00000000000${index + 1}`,
    originals: [
      {
        key: `tenants/owned/exports/${table}.parquet`,
        versionId: `original-${index}`,
        lastModified: '2026-10-06T22:15:30Z',
        storageDate: '2026-10-06T22:15:31Z',
      },
    ],
  })),
  credentials: { email: 'fixture@example.test', password: 'fixture-password' },
  environment: {
    CLICKSEC_MANAGED_PROVISIONING_ENABLED: 'true',
    CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE: `${directory}/managed-admin.json`,
    CLICKSEC_MANAGED_TENANT_BINDINGS_FILE: `${directory}/registry.json`,
  },
};

function ports(change: Partial<typeof descriptor> = {}) {
  return {
    read: jest.fn(async (path: string) =>
      JSON.stringify(
        path.endsWith('genuine-age-descriptor.json')
          ? { ...descriptor, ...change }
          : locator,
      ),
    ),
    now: () => Date.parse(eligibleAfter),
  };
}

it('refuses the setup locator before eligibility without reading private credentials', async () => {
  const fixture = ports();
  await expect(
    loadGenuineArchiveAgeFixture({
      ...fixture,
      now: () => Date.parse(eligibleAfter) - 1,
    }),
  ).rejects.toThrow('not yet eligible');
  expect(fixture.read).toHaveBeenCalledTimes(1);
});

it('reads only the exact retained descriptor and verifies all seven distinct families', async () => {
  const fixture = ports();
  const retained = await loadGenuineArchiveAgeFixture(fixture);
  expect(retained.manifests).toHaveLength(7);
  expect(fixture.read.mock.calls.map(([path]) => path)).toEqual([
    '/tmp/clicksec-expiry-aged-product-20261006.json',
    locator.descriptorPath,
  ]);
});

it.each([
  { directory: '/tmp/unrelated-proof' },
  { eligibleAfter: '2026-10-07T22:15:33.000Z' },
  { containers: { ...locator.containers, hot: `${prefix}-mongo` } },
  { mongoUri: 'mongodb://127.0.0.1:12347/unrelated?replicaSet=archiveProof' },
  {
    manifests: descriptor.manifests
      .slice(0, 1)
      .flatMap(value => Array.from({ length: 7 }, () => value)),
  },
])('refuses a changed ownership or setup boundary', async change => {
  await expect(loadGenuineArchiveAgeFixture(ports(change))).rejects.toThrow();
});
