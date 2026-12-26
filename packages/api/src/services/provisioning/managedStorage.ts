import { randomBytes } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import SqlString from 'sqlstring';

import {
  type ManagedTenant,
  ManagedTenantSchema,
} from '@/services/clicksecManagedTenantBinding';
import type { ManagedProvisioningConfig } from '@/services/provisioning/managedProvisioningConfig';
import {
  managedHotTables,
  managedSchemaStatements,
} from '@/services/provisioning/managedSchema';

type Client = ReturnType<typeof createNativeClient>;

export async function assertManagedDatabaseOwnership(
  client: Client,
  tenant: ManagedTenant,
): Promise<void> {
  const result = await client.query({
    query:
      'SELECT toString(uuid) AS uuid, engine FROM system.databases WHERE name = {database:String}',
    query_params: { database: tenant.database },
    format: 'JSONEachRow',
  });
  const rows = await result.json<{ uuid: string; engine: string }>();
  if (
    rows.length !== 1 ||
    rows[0].uuid !== tenant.databaseUuid ||
    rows[0].engine !== 'Atomic'
  )
    throw new Error('Managed database ownership mismatch');
}

export async function ensureManagedStorage(
  input: ManagedTenant,
  client: Client,
  config: ManagedProvisioningConfig,
): Promise<void> {
  const tenant = ManagedTenantSchema.parse(input);
  if (tenant.host !== config.host || tenant.endpoint !== config.endpoint)
    throw new Error('Managed storage endpoint mismatch');
  const current = tenant.pending ?? tenant.active!;
  await client.command({
    query: `CREATE DATABASE IF NOT EXISTS ${tenant.database} UUID ${SqlString.escape(tenant.databaseUuid)} ENGINE = Atomic`,
  });
  await assertManagedDatabaseOwnership(client, tenant);
  for (const query of await managedSchemaStatements(
    config.schemaDirectory,
    tenant.database,
  ))
    await client.command({ query });
  const limits = config.limits;
  for (const [kind, principal] of [
    ['reader', current.reader],
    ['writer', current.writer],
  ] as const) {
    // readonly=2 permits the maintained clients' query formatting settings.
    // READONLY locks that setting; table grants and ceilings remain the fence.
    await client.command({
      query: `CREATE USER IF NOT EXISTS ${principal.username} IDENTIFIED WITH sha256_password BY ${SqlString.escape(principal.password)} DEFAULT DATABASE ${tenant.database} DEFAULT ROLE NONE GRANTEES NONE SETTINGS readonly = ${kind === 'reader' ? 2 : 0} READONLY, insert_allow_materialized_columns = 0 READONLY, max_memory_usage = ${limits.maxMemoryBytes} MAX ${limits.maxMemoryBytes}, max_execution_time = ${limits.maxExecutionSeconds} MAX ${limits.maxExecutionSeconds}, max_concurrent_queries_for_user = ${limits.maxConcurrentQueries} READONLY, max_threads = ${limits.maxThreads} MAX ${limits.maxThreads}, max_result_rows = 100000 MAX 100000`,
    });
    for (const table of managedHotTables)
      await client.command({
        query: `GRANT ${kind === 'reader' ? 'SELECT' : 'INSERT'} ON ${tenant.database}.${table} TO ${principal.username}`,
      });
    if (kind === 'reader') {
      // The maintained search UI describes schema metadata and inspects skip
      // indexes. ClickHouse filters index rows by the reader's table grants.
      await client.command({
        query: `GRANT SHOW COLUMNS ON system.tables TO ${principal.username}`,
      });
      await client.command({
        query: `GRANT SELECT ON system.data_skipping_indices TO ${principal.username}`,
      });
      await client.command({
        query: `GRANT SELECT(name,database,table,active,min_time,max_time) ON system.parts TO ${principal.username}`,
      });
    }
    const probe = createNativeClient({
      url: config.host,
      ...principal,
      log: { level: 127 },
    });
    try {
      await (
        await probe.query({ query: 'SELECT 1', format: 'JSONEachRow' })
      ).json();
    } finally {
      await probe.close();
    }
  }
  await client.command({
    query: `CREATE QUOTA IF NOT EXISTS ${current.reader.username}_quota KEYED BY user_name FOR INTERVAL 1 HOUR MAX queries = ${limits.queriesPerHour} TO ${current.reader.username}, ${current.writer.username}`,
  });
}

export async function retireManagedGeneration(
  client: Client,
  tenant: ManagedTenant,
  retired: ManagedTenant['retired'][number],
): Promise<void> {
  await assertManagedDatabaseOwnership(client, tenant);
  for (const user of [retired.reader, retired.writer]) {
    await client.command({
      query: `ALTER USER ${user} IDENTIFIED WITH sha256_password BY '${randomBytes(32).toString('hex')}' HOST NONE`,
    });
    await client.command({ query: `REVOKE ALL ON *.* FROM ${user}` });
    await client.command({
      query: `KILL QUERY WHERE user = ${SqlString.escape(user)} SYNC`,
    });
  }
}
