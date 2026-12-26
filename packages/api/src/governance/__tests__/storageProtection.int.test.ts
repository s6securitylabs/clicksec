import { randomBytes, randomUUID } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import SqlString from 'sqlstring';

import { readManagedHotUsage } from '@/governance/hotUsage';
import { inspectManagedHotProtection } from '@/governance/storageProtection';
import type { ManagedTenant } from '@/services/clicksecManagedTenantBinding';
import type { ManagedProvisioningConfig } from '@/services/provisioning/managedProvisioningConfig';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { ensureManagedStorage } from '@/services/provisioning/managedStorage';
import {
  loadPrivateRegistry,
  savePrivateRegistry,
} from '@/services/provisioning/privateRegistryStore';
import { provisionManagedTenant } from '@/services/provisioning/provisionManagedTenant';
import {
  createOwnedFileFixture,
  readManagedSchemaSeed,
} from '@/testSupport/ownedFileFixture';
import { requireScratchClickHouseUrl } from '@/testSupport/scratchDatabases';

const url = requireScratchClickHouseUrl(
  'CLICKSEC_GOVERNANCE_CH_TEST_URL',
  'CLICKSEC_GOVERNANCE_CH_TEST_ISOLATED',
);

describe('actual managed hot legal-hold prerequisites', () => {
  it('observes all eight receipt clocks and refuses unexpected TTL, changed clocks and foreign ownership', async () => {
    const files = await createOwnedFileFixture('clicksec-hold-physical-');
    const registryFile = files.path('registry.json');
    const configFile = files.path('admin.json');
    const schemaDirectory = await files.mkdir(files.path('seed'));
    for (const name of [
      '00002_otel_logs.sql',
      '00003_otel_metrics.sql',
      '00004_hyperdx_sessions.sql',
      '00005_otel_traces.sql',
      '00009_clicksec_event_dedup.sql',
      '00012_clicksec_archive_receipts.sql',
    ]) {
      await files.write(
        files.path(`seed/${name}`),
        await readManagedSchemaSeed(name),
      );
    }
    const adminName = `cs_hold_inspect_${randomBytes(8).toString('hex')}`;
    const bootstrap = createNativeClient({ url, log: { level: 127 } });
    const config: ManagedProvisioningConfig = {
      version: 1,
      host: url!,
      endpoint: 'tcp://127.0.0.1:9000',
      username: adminName,
      password: randomBytes(32).toString('hex'),
      schemaDirectory,
      filesystem: 'local-posix',
      limits: {
        maxMemoryBytes: 1024 ** 3,
        maxExecutionSeconds: 30,
        maxConcurrentQueries: 4,
        maxThreads: 2,
        queriesPerHour: 10000,
      },
    };
    const admin = createNativeClient({
      url,
      username: config.username,
      password: config.password,
      log: { level: 127 },
    });
    let tenant: ManagedTenant | undefined;
    let createdAdmin = false;
    try {
      await bootstrap.command({
        query: `CREATE USER ${adminName} IDENTIFIED WITH sha256_password BY ${SqlString.escape(config.password)}`,
      });
      createdAdmin = true;
      await bootstrap.command({
        query: `GRANT CURRENT GRANTS ON *.* TO ${adminName} WITH GRANT OPTION`,
      });
      tenant = await provisionManagedTenant(
        randomBytes(12).toString('hex'),
        {},
        {
          host: config.host,
          endpoint: config.endpoint,
          load: () => loadPrivateRegistry(registryFile),
          save: value => savePrivateRegistry(registryFile, value),
          beginAudit: async () => {},
          completeAudit: async () => {},
          ensureStorage: value => ensureManagedStorage(value, admin, config),
          ensureMetadata: async () => {},
          retire: async () => {
            throw new Error('No rotation in this fixture');
          },
        },
      );
      await files.write(configFile, JSON.stringify(config));
      process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED = 'true';
      process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE = configFile;
      process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE = registryFile;
      const observed = await inspectManagedHotProtection(tenant.teamId);
      expect(observed.database).toBe(tenant.database);
      expect(observed.tables.map(table => table.name)).toEqual(
        managedHotTables,
      );
      for (const table of managedHotTables) {
        await admin.command({
          query: `INSERT INTO ${tenant.database}.${table} (${table.startsWith('otel_metrics') ? 'TimeUnix' : 'Timestamp'}) VALUES ('2020-01-01 00:00:00')`,
        });
        const rows = await (
          await admin.query({
            query: `SELECT countIf(__clicksec_received_at > now64(9) - INTERVAL 1 HOUR) AS current FROM ${tenant.database}.${table}`,
            format: 'JSONEachRow',
          })
        ).json<{ current: string | number }>();
        expect(Number(rows.at(0)?.current)).toBe(1);
      }
      const usage = await readManagedHotUsage(tenant.teamId);
      expect(usage.rows).toBe('8');
      expect(usage.tables.map(table => table.name).sort()).toEqual(
        [...managedHotTables].sort(),
      );
      expect(usage.tables.every(table => table.rows === '1')).toBe(true);
      expect(BigInt(usage.compressedBytes)).toBeGreaterThan(0n);
      expect(BigInt(usage.uncompressedBytes)).toBeGreaterThan(0n);
      expect(JSON.stringify(usage)).not.toContain(config.password);
      await admin.command({
        query: `CREATE TABLE ${tenant.database}.unexpected_rollup (Timestamp DateTime) ENGINE = MergeTree ORDER BY Timestamp TTL Timestamp + INTERVAL 1 DAY`,
      });
      await expect(inspectManagedHotProtection(tenant.teamId)).rejects.toThrow(
        /TTL/,
      );
      await admin.command({
        query: `DROP TABLE ${tenant.database}.unexpected_rollup SYNC`,
      });
      await admin.command({
        query: `ALTER TABLE ${tenant.database}.otel_logs MODIFY COLUMN __clicksec_received_at DateTime64(9) DEFAULT now64(9)`,
      });
      await expect(inspectManagedHotProtection(tenant.teamId)).rejects.toThrow(
        /receipt clock/,
      );
      await admin.command({
        query: `ALTER TABLE ${tenant.database}.otel_logs MODIFY COLUMN __clicksec_received_at DateTime64(9) MATERIALIZED now64(9)`,
      });
      const registry = await loadPrivateRegistry(registryFile);
      const changed = structuredClone(registry);
      const owned = changed.teams.at(0);
      if (!owned) throw new Error('Fixture registry missing');
      owned.databaseUuid = randomUUID();
      await savePrivateRegistry(registryFile, changed);
      await expect(inspectManagedHotProtection(tenant.teamId)).rejects.toThrow(
        /storage unavailable/,
      );
      await expect(readManagedHotUsage(tenant.teamId)).rejects.toThrow(
        /storage unavailable/,
      );
      await savePrivateRegistry(registryFile, registry);
      await expect(
        inspectManagedHotProtection(randomBytes(12).toString('hex')),
      ).rejects.toThrow(/storage unavailable/);
    } finally {
      delete process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED;
      delete process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE;
      delete process.env.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE;
      const cleanupTenant =
        tenant ?? (await loadPrivateRegistry(registryFile)).teams.at(0);
      if (cleanupTenant) {
        for (const generation of [
          cleanupTenant.active,
          cleanupTenant.pending,
        ]) {
          if (!generation) continue;
          await bootstrap.command({
            query: `DROP QUOTA IF EXISTS ${generation.reader.username}_quota`,
          });
          for (const principal of [generation.reader, generation.writer])
            await bootstrap.command({
              query: `DROP USER IF EXISTS ${principal.username}`,
            });
        }
        await bootstrap.command({
          query: `DROP DATABASE IF EXISTS ${cleanupTenant.database} SYNC`,
        });
      }
      if (createdAdmin)
        await bootstrap.command({ query: `DROP USER ${adminName}` });
      await Promise.all([admin.close(), bootstrap.close()]);
      // This fixture exclusively owns the random directory and all its files.

      await files.close();
    }
  });
});
