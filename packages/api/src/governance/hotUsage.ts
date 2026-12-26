import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import { inspectManagedHotProtection } from '@/governance/storageProtection';
import { unsignedCount } from '@/governance/usageAccounting';
import { managedHotTables } from '@/services/provisioning/managedSchema';
import { resolveManagedTeamStorage } from '@/services/provisioning/resolveManagedTeamStorage';

const observation = z.object({
  name: z.enum(managedHotTables),
  uuid: z.string().uuid(),
  rows: unsignedCount,
  compressedBytes: unsignedCount,
  uncompressedBytes: unsignedCount,
});

export function validateHotUsage(
  raw: unknown,
  owned: readonly { name: string; uuid: string }[],
) {
  const rows = z.array(observation).length(8).parse(raw);
  if (
    owned.length !== 8 ||
    new Set(rows.map(row => row.name)).size !== 8 ||
    rows.some(
      row =>
        !owned.some(
          table => table.name === row.name && table.uuid === row.uuid,
        ),
    )
  )
    throw new Error('Physical hot usage lost its owned table authority');
  const sum = (getCount: (row: z.infer<typeof observation>) => string) =>
    unsignedCount.parse(
      rows.reduce((total, row) => total + BigInt(getCount(row)), 0n).toString(),
    );
  return {
    rows: sum(row => row.rows),
    compressedBytes: sum(row => row.compressedBytes),
    uncompressedBytes: sum(row => row.uncompressedBytes),
    tables: rows.map(({ uuid: _uuid, ...row }) => row),
  };
}

/** Active physical parts include stored duplicates and exclude metadata,
 * inactive parts and replication overhead; they are not a billing invoice.
 */
export async function readManagedHotUsage(teamId: string) {
  const owned = await inspectManagedHotProtection(teamId);
  const storage = await resolveManagedTeamStorage(teamId);
  if (storage.database !== owned.database)
    throw new Error('Managed physical database changed');
  const client = createNativeClient({
    url: storage.host,
    username: storage.username,
    password: storage.password,
    log: { level: 127 },
  });
  try {
    const result = await client.query({
      query: `SELECT t.name AS name, toString(t.uuid) AS uuid,
        toString(sum(p.rows)) AS rows,
        toString(sum(p.data_compressed_bytes)) AS compressedBytes,
        toString(sum(p.data_uncompressed_bytes)) AS uncompressedBytes
        FROM system.tables AS t
        LEFT JOIN system.parts AS p ON p.database = t.database AND p.table = t.name AND p.active
        WHERE t.database = {database:String} AND t.name IN {tables:Array(String)}
        GROUP BY t.name, t.uuid ORDER BY t.name LIMIT 9`,
      query_params: {
        database: storage.database,
        tables: [...managedHotTables],
      },
      clickhouse_settings: {
        max_execution_time: 30,
        max_threads: 2,
        max_result_rows: '9',
      },
      format: 'JSONEachRow',
    });
    const measured = validateHotUsage(await result.json(), owned.tables);
    return { ...measured, observedAt: new Date().toISOString() };
  } finally {
    await client.close();
  }
}
