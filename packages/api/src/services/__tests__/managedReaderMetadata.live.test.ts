import { randomBytes } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import type {
  ManagedTenant,
  ManagedTenantRegistry,
} from '@/services/clicksecManagedTenantBinding';
import type { ManagedProvisioningConfig } from '@/services/provisioning/managedProvisioningConfig';
import { ensureManagedStorage } from '@/services/provisioning/managedStorage';
import { provisionManagedTenant } from '@/services/provisioning/provisionManagedTenant';
import {
  createOwnedFileFixture,
  readManagedSchemaSeed,
} from '@/testSupport/ownedFileFixture';

const url = process.env.CLICKSEC_MANAGED_METADATA_PROOF_URL;
if (
  url &&
  (process.env.CLICKSEC_MANAGED_METADATA_PROOF_ISOLATED !== '1' ||
    !['127.0.0.1', 'localhost'].includes(new URL(url).hostname))
)
  throw new Error('Owned loopback metadata fixture required');
const live = url ? describe : describe.skip;

async function removeOwnedDatabase(
  admin: ReturnType<typeof createNativeClient>,
  tenant: ManagedTenant,
) {
  const observed = await (
    await admin.query({
      query:
        'SELECT toString(uuid) AS uuid FROM system.databases WHERE name={database:String}',
      query_params: { database: tenant.database },
      format: 'JSONEachRow',
    })
  ).json<{ uuid: string }>();
  if (!observed.length) return;
  if (observed.length !== 1 || observed[0]?.uuid !== tenant.databaseUuid)
    throw new Error('Fixture database ownership changed');
  await admin.command({ query: `DROP DATABASE ${tenant.database} SYNC` });
}

live('actual managed reader metadata access', () => {
  it('describes browser metadata and exposes index rows only for its granted tenant tables', async () => {
    const fixture = await createOwnedFileFixture('clicksec-reader-metadata-');
    const schemaDirectory = fixture.path('seed');
    await fixture.mkdir(schemaDirectory, { mode: 0o700 });
    for (const name of [
      '00002_otel_logs.sql',
      '00003_otel_metrics.sql',
      '00004_hyperdx_sessions.sql',
      '00005_otel_traces.sql',
      '00009_clicksec_event_dedup.sql',
      '00012_clicksec_archive_receipts.sql',
    ])
      await fixture.write(
        fixture.path(`seed/${name}`),
        await readManagedSchemaSeed(name),
        { mode: 0o600 },
      );
    const config: ManagedProvisioningConfig = {
      version: 1,
      host: url!,
      endpoint: process.env.CLICKSEC_MANAGED_METADATA_PROOF_ENDPOINT!,
      username: 'default',
      password: '',
      schemaDirectory,
      filesystem: 'local-posix',
      limits: {
        maxMemoryBytes: 1024 ** 3,
        maxExecutionSeconds: 30,
        maxConcurrentQueries: 4,
        maxThreads: 2,
        queriesPerHour: 10_000,
      },
    };
    const admin = createNativeClient({ url, log: { level: 127 } });
    let registry: ManagedTenantRegistry = {
      version: 2,
      revision: 0,
      teams: [],
    };
    const clients: ReturnType<typeof createNativeClient>[] = [];
    try {
      const effects = {
        host: config.host,
        endpoint: config.endpoint,
        load: async () => registry,
        save: async (next: ManagedTenantRegistry) => {
          registry = next;
        },
        beginAudit: async () => {},
        completeAudit: async () => {},
        ensureMetadata: async () => {},
        retire: async () => {},
        ensureStorage: (tenant: Parameters<typeof ensureManagedStorage>[0]) =>
          ensureManagedStorage(tenant, admin, config),
      };
      const a = await provisionManagedTenant(
        randomBytes(12).toString('hex'),
        {},
        effects,
      );
      const b = await provisionManagedTenant(
        randomBytes(12).toString('hex'),
        {},
        effects,
      );
      const reader = createNativeClient({
        url,
        ...a.active!.reader,
        log: { level: 127 },
      });
      const writer = createNativeClient({
        url,
        ...a.active!.writer,
        log: { level: 127 },
      });
      clients.push(reader, writer);
      const described = await (
        await reader.query({
          query: 'DESCRIBE system.tables',
          format: 'JSONEachRow',
        })
      ).json<{ name: string }>();
      expect(described.some(column => column.name === 'database')).toBe(true);
      const indices = await (
        await reader.query({
          query:
            'SELECT database, table, name FROM system.data_skipping_indices',
          format: 'JSONEachRow',
        })
      ).json<{ database: string; table: string; name: string }>();
      expect(indices.length).toBeGreaterThan(0);
      expect(indices.every(index => index.database === a.database)).toBe(true);
      for (const database of [a.database, b.database])
        await admin.command({
          query: `INSERT INTO ${database}.otel_logs (Timestamp,Body) VALUES (now64(9),'physical metadata fixture')`,
        });
      const parts = await (
        await reader.query({
          query:
            'SELECT name,database,table,active,min_time,max_time FROM system.parts',
          format: 'JSONEachRow',
        })
      ).json<{ database: string }>();
      expect(parts.length).toBeGreaterThan(0);
      expect(parts.every(part => part.database === a.database)).toBe(true);
      await expect(
        reader.query({ query: 'SELECT path FROM system.parts' }),
      ).rejects.toThrow(/ACCESS_DENIED|Not enough privileges/);
      await expect(
        reader.query({ query: `SELECT * FROM ${b.database}.otel_logs` }),
      ).rejects.toThrow(/ACCESS_DENIED|Not enough privileges/);
      await expect(
        reader.query({ query: 'SELECT * FROM system.query_log' }),
      ).rejects.toThrow(/ACCESS_DENIED|Not enough privileges/);
      await expect(
        writer.query({ query: 'SELECT * FROM system.data_skipping_indices' }),
      ).rejects.toThrow(/ACCESS_DENIED|Not enough privileges/);
      await expect(
        reader.command({
          query: `INSERT INTO ${a.database}.otel_logs (Timestamp) VALUES (now64(9))`,
        }),
      ).rejects.toThrow(/ACCESS_DENIED|Not enough privileges|readonly/);
      // The same additive grant step also repairs an already-created reader.
      await admin.command({
        query: `REVOKE SHOW COLUMNS ON system.tables FROM ${a.active!.reader.username}`,
      });
      await ensureManagedStorage(a, admin, config);
      await (
        await reader.query({
          query: 'DESCRIBE system.tables',
          format: 'JSONEachRow',
        })
      ).json();
    } finally {
      await Promise.all(clients.map(client => client.close()));
      for (const tenant of registry.teams) {
        for (const generation of [tenant.active, tenant.pending])
          if (generation) {
            await admin.command({
              query: `DROP QUOTA IF EXISTS ${generation.reader.username}_quota`,
            });
            for (const principal of [generation.reader, generation.writer])
              await admin.command({
                query: `DROP USER IF EXISTS ${principal.username}`,
              });
          }
        await removeOwnedDatabase(admin, tenant);
      }
      await admin.close();
      await fixture.close();
    }
  });
});
