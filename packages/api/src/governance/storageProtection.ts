import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import { inspectArchiveHoldProtection } from '@/governance/archiveHoldProtection';
import { hasHotTableTtl } from '@/governance/hotTableTtl';
import { assertNoLeftoverNativeArchive } from '@/governance/leftoverNativeArchive';
import { inspectArchiveBucketSafety } from '@/lake/archiveBucketSafety';
import { productionLakeConfigurationFromEnvironment } from '@/lake/productionLakeReader';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const physicalTable = z.object({
  name: z.string().min(1),
  uuid: z
    .string()
    .uuid()
    .refine(value => value !== '00000000-0000-0000-0000-000000000000'),
  engine: z.string(),
  create_table_query: z.string(),
});
const physicalClock = z.object({
  table: z.string(),
  name: z.string(),
  type: z.string(),
  default_kind: z.string(),
  default_expression: z.string(),
});
const layout = z.object({
  tables: z.array(physicalTable).min(8).max(1000),
  clocks: z.array(physicalClock).max(1000),
});
const inspections = getCounter('hyperdx.governance.storage_protection_checks', {
  description: 'Physical legal-hold prerequisites by bounded outcome.',
});

/** Inspect every physical table for automatic TTL, including unexpected rollups. */
export function validateHotStorageProtection(input: unknown) {
  const { tables, clocks } = layout.parse(input);
  if (tables.some(table => hasHotTableTtl(table.create_table_query)))
    throw new Error('Automatic hot TTL would bypass legal hold');
  const tableMap = new Map(tables.map(table => [table.name, table]));
  if (tableMap.size !== tables.length)
    throw new Error('Ambiguous hot table metadata');
  return managedHotTables.map(name => {
    const table = tableMap.get(name);
    const matches = clocks.filter(clock => clock.table === name);
    const clock = matches.at(0);
    if (
      !table ||
      !['MergeTree', 'ReplacingMergeTree'].includes(table.engine) ||
      matches.length !== 1 ||
      !clock ||
      clock.name !== '__clicksec_received_at' ||
      clock.type !== 'DateTime64(9)' ||
      clock.default_kind !== 'MATERIALIZED' ||
      clock.default_expression.replaceAll(/\s/g, '') !== 'now64(9)'
    )
      throw new Error(
        'Owned hot table lacks a protected storage receipt clock',
      );
    return { name, uuid: table.uuid };
  });
}

export async function inspectManagedHotProtection(teamId: string) {
  const storage = await resolveManagedTeamStorage(teamId);
  const client = createNativeClient({
    url: storage.host,
    username: storage.username,
    password: storage.password,
    log: { level: 127 },
  });
  const query_params = { database: storage.database };
  const clickhouse_settings = {
    max_execution_time: 30,
    max_threads: 2,
    max_result_rows: '1001',
  };
  try {
    const [tables, clocks] = await Promise.all([
      client
        .query({
          query:
            'SELECT name, toString(uuid) AS uuid, engine, create_table_query FROM system.tables WHERE database = {database:String} LIMIT 1001',
          query_params,
          clickhouse_settings,
          format: 'JSONEachRow',
        })
        .then(result => result.json()),
      client
        .query({
          query:
            "SELECT table, name, type, default_kind, default_expression FROM system.columns WHERE database = {database:String} AND name = '__clicksec_received_at' LIMIT 1001",
          query_params,
          clickhouse_settings,
          format: 'JSONEachRow',
        })
        .then(result => result.json()),
    ]);
    return {
      database: storage.database,
      tables: validateHotStorageProtection({ tables, clocks }),
      observedAt: new Date().toISOString(),
    };
  } finally {
    await client.close();
  }
}

/** Public hold admission requires actual hot and object-store protection. */
export async function assertTeamHoldProtection(
  teamId: string,
  actorId: string,
) {
  setBusinessContext({ teamId, userId: actorId });
  try {
    await assertNoLeftoverNativeArchive(teamId);
    const configuration = productionLakeConfigurationFromEnvironment();
    if (
      ![
        configuration.storageEndpoint,
        configuration.storageBucket,
        configuration.storageAccessKey,
        configuration.storageSecretKey,
      ].every(Boolean)
    )
      throw new Error('Archive protection is unavailable');
    const [hot, archive, pins] = await Promise.all([
      inspectManagedHotProtection(teamId),
      inspectArchiveBucketSafety(configuration),
      inspectArchiveHoldProtection(teamId, configuration),
    ]);
    if (archive.automaticExpiry !== 'none' || archive.versioning !== 'enabled')
      throw new Error(
        'Archive automatic expiry or version protection is unsafe',
      );
    inspections.add(1, { outcome: 'protected' });
    return { hot, archive, pins };
  } catch (error) {
    inspections.add(1, { outcome: 'refused' });
    throw error;
  }
}
