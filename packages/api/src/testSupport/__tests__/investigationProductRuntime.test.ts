import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import { availablePort } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import { managedSchemaStatements } from '@/services/provisioning/managedSchema';
import { investigationApiProcess } from '@/testSupport/investigationApiProcess';
import { createInvestigationProductRuntime } from '@/testSupport/investigationProductRuntime';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

jest.mock('@/__tests__/pipelineDeliveryLiveTestUtils', () => ({
  availablePort: jest.fn(),
}));
jest.mock('@/lake/__tests__/archiveLiveFixture', () => ({
  createArchiveLiveFixture: jest.fn(),
}));
jest.mock('@/testSupport/investigationApiProcess', () => ({
  investigationApiProcess: jest.fn(),
}));

const tables = [
  'otel_logs',
  'otel_traces',
  'otel_metrics_gauge',
  'otel_metrics_sum',
  'otel_metrics_histogram',
  'otel_metrics_exponential_histogram',
  'otel_metrics_summary',
];
const originalEnv = process.env;

beforeEach(async () => {
  process.env = { ...originalEnv };
  jest.clearAllMocks();
  const files = await createOwnedFileFixture('clicksec-investigation-seeds-');
  // No network/services: only the actual private seed preparation is exercised.
  const client = createNativeClient({ url: 'http://127.0.0.1:1' });
  jest.mocked(createArchiveLiveFixture).mockResolvedValue({
    files,
    directory: files.directory,
    client,
    configuration: {
      enabled: true,
      clickhouseUrl: 'http://127.0.0.1:1',
      clickhouseUser: 'fixture',
      clickhousePassword: 'fixture-private-password',
      storageEndpoint: 'http://127.0.0.1:2',
      storageBucket: 'fixture-bucket',
      storageAccessKey: 'fixture-access',
      storageSecretKey: 'fixture-private-secret',
      staleAfterMs: 30000,
      observationPrecisionMs: 1000,
    },
    request: () => {
      throw new Error('Storage effects unavailable in bounded seed fixture');
    },
    bucket: 'fixture-bucket',
    tcpEndpoint: 'tcp://127.0.0.1:3',
    mongoUri: 'mongodb://127.0.0.1:4/owned_fixture',
    containers: { hot: 'unused', storage: 'unused', mongo: 'unused' },
    close: async () => {
      await client.close();
      await files.close();
    },
  });
  jest
    .mocked(availablePort)
    .mockResolvedValueOnce(41001)
    .mockResolvedValueOnce(41002)
    .mockResolvedValueOnce(41003);
  jest.mocked(investigationApiProcess).mockReturnValue({
    start: async () => undefined,
    stop: async () => undefined,
    crash: async () => 'SIGKILL',
  });
});

afterEach(() => {
  process.env = originalEnv;
});

it('supplies the packaged schema to managed provisioning for every signal table', async () => {
  const runtime = await createInvestigationProductRuntime(true);
  try {
    const statements = await managedSchemaStatements(
      runtime.fixture.files.path('managed-seed'),
      'clicksec_owned_fixture',
    );
    for (const table of tables)
      expect(
        statements.some(statement =>
          statement.startsWith(
            `CREATE TABLE IF NOT EXISTS clicksec_owned_fixture.${table}\n`,
          ),
        ),
      ).toBe(true);
    expect(
      statements.filter(statement => statement.startsWith('CREATE TABLE')),
    ).toHaveLength(8);
    expect(statements.some(statement => /\bTTL\s/i.test(statement))).toBe(
      false,
    );
    expect(investigationApiProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        CLICKSEC_MANAGED_PROVISIONING_ENABLED: 'true',
      }),
      41001,
      true,
    );
  } finally {
    await runtime.close();
  }
});
