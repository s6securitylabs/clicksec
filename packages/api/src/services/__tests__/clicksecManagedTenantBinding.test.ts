import { getClicksecManagedReadBinding } from '@/services/clicksecManagedReadBinding';
import { ManagedTenantRegistrySchema } from '@/services/clicksecManagedTenantBinding';
import { getClicksecManagedWriterBinding } from '@/services/clicksecManagedWriterBinding';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

const teamId = '507f1f77bcf86cd799439011';
let fixture: Awaited<ReturnType<typeof createOwnedFileFixture>>;
let file: string;
const managedTenantFixture = () => ({
  teamId,
  connectionId: '507f1f77bcf86cd799439021',
  sourceIds: {
    logs: '507f1f77bcf86cd799439031',
    traces: '507f1f77bcf86cd799439032',
    metrics: '507f1f77bcf86cd799439033',
    sessions: '507f1f77bcf86cd799439034',
  },
  database: 'clicksec_owned_a',
  databaseUuid: '13ba26bd-ab64-413c-a4a5-4c2c10dd888a',
  host: 'http://127.0.0.1:8123',
  endpoint: 'tcp://127.0.0.1:9000',
  active: {
    generation: 1,
    audit: {
      correlationId: '5d7f41e7-3c54-4a44-b4d0-5ad636a08a01',
      operation: 'provision' as const,
      reason: 'Automatic managed team provisioning',
      completed: true,
    },
    reader: { username: 'reader_a', password: 'reader-secret-a' },
    writer: { username: 'writer_a', password: 'writer-secret-a' },
  },
  retired: [],
});

beforeEach(async () => {
  fixture = await createOwnedFileFixture('clicksec-tenant-registry-');
  file = fixture.path('tenants.json');
  process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE = file;
});
afterEach(async () => {
  delete process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE;
  delete process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE;
  delete process.env.CLICKSEC_MANAGED_READ_ENABLED;
  await fixture.close();
});

it('never exposes a pending generation before atomic publication', async () => {
  const { active, ...tenant } = managedTenantFixture();
  await fixture.write(
    file,
    JSON.stringify({
      version: 2,
      revision: 1,
      teams: [{ ...tenant, pending: active }],
    }),
    { mode: 0o600 },
  );
  await expect(getClicksecManagedReadBinding(teamId)).rejects.toThrow(
    'unavailable',
  );
  await expect(getClicksecManagedWriterBinding(teamId)).rejects.toThrow(
    'unavailable',
  );
});

it.each(['legacy', 'disabled', 'public'])(
  'fails closed for %s registry configuration',
  async mode => {
    await fixture.write(
      file,
      JSON.stringify({
        version: 2,
        revision: 1,
        teams: [managedTenantFixture()],
      }),
      { mode: 0o600 },
    );
    if (mode === 'legacy')
      process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE =
        '/tmp/untrusted-legacy.json';
    if (mode === 'disabled')
      process.env.CLICKSEC_MANAGED_READ_ENABLED = 'false';
    if (mode === 'public') await fixture.chmod(file, 0o644);
    await expect(getClicksecManagedReadBinding(teamId)).rejects.toThrow(
      'unavailable',
    );
    await expect(getClicksecManagedWriterBinding(teamId)).rejects.toThrow(
      'unavailable',
    );
  },
);

it.each(['reader', 'source', 'database', 'uuid'])(
  'rejects duplicate %s ownership',
  async field => {
    const first = managedTenantFixture();
    const second = {
      ...first,
      teamId: '507f1f77bcf86cd799439012',
      connectionId: '507f1f77bcf86cd799439022',
      database: 'other_database',
      databaseUuid: '23ba26bd-ab64-413c-a4a5-4c2c10dd888a',
      sourceIds: {
        logs: '507f1f77bcf86cd799439041',
        traces: '507f1f77bcf86cd799439042',
        metrics: '507f1f77bcf86cd799439043',
        sessions: '507f1f77bcf86cd799439044',
      },
      active: {
        generation: 1,
        audit: {
          correlationId: '5d7f41e7-3c54-4a44-b4d0-5ad636a08a02',
          operation: 'provision' as const,
          reason: 'Automatic managed team provisioning',
          completed: true,
        },
        reader: { username: 'other_reader', password: 'private-reader' },
        writer: { username: 'other_writer', password: 'private-writer' },
      },
    };
    if (field === 'reader')
      second.active.reader.username = first.active.reader.username;
    if (field === 'source') second.sourceIds.logs = first.sourceIds.logs;
    if (field === 'database') second.database = first.database;
    if (field === 'uuid') second.databaseUuid = first.databaseUuid;
    expect(() =>
      ManagedTenantRegistrySchema.parse({
        version: 2,
        revision: 1,
        teams: [first, second],
      }),
    ).toThrow('Conflicting ownership');
  },
);

it('projects reader and writer from the same private active generation', async () => {
  const tenant = managedTenantFixture();
  await fixture.write(
    file,
    JSON.stringify({ version: 2, revision: 1, teams: [tenant] }),
    { mode: 0o600 },
  );
  await expect(getClicksecManagedReadBinding(teamId)).resolves.toEqual({
    teamId,
    connectionId: tenant.connectionId,
    database: tenant.database,
    host: tenant.host,
    ...tenant.active.reader,
  });
  await expect(getClicksecManagedWriterBinding(teamId)).resolves.toEqual({
    teamId,
    database: tenant.database,
    endpoint: tenant.endpoint,
    ...tenant.active.writer,
  });
});

it('loads a file that still has the removed native entries, without using them', async () => {
  const tenant = managedTenantFixture();
  const snapshot = {
    reference: { generation: 1 },
    writer: tenant.active.writer,
  };
  await fixture.write(
    file,
    JSON.stringify({
      version: 2,
      revision: 4,
      teams: [
        {
          ...tenant,
          active: {
            ...tenant.active,
            nativeOriginals: { format: 'clicksec.otlp-output.v1' },
            nativeOrigins: { format: 'clicksec.otlp-origin-storage.v1' },
            writerSnapshot: snapshot,
          },
          retired: [
            {
              generation: 1,
              reader: 'reader_old',
              writer: 'writer_old',
              revoked: false,
              readerRevoked: true,
              writerSnapshot: snapshot,
            },
          ],
          writerLeaseGroups: [{ reference: { generation: 1 } }],
          writerGraphSnapshots: [{ graphHash: 'a'.repeat(64) }],
        },
      ],
    }),
    { mode: 0o600 },
  );
  await expect(getClicksecManagedWriterBinding(teamId)).resolves.toEqual({
    teamId,
    database: tenant.database,
    endpoint: tenant.endpoint,
    ...tenant.active.writer,
  });
});
