import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import {
  buildHotRetentionCommand,
  observeHotRetentionMutation,
} from '@/governance/hotRetentionSql';
import { hasHotTableTtl } from '@/governance/hotTableTtl';

type Client = ReturnType<typeof createNativeClient>;
export interface HotRetentionPhysicalAuthority {
  database: string;
  table: string;
  tableUuid: string;
  cutoffNanos: string;
  validUntilNanos: string;
  jobId: string;
  attemptId: string;
}
const decimal = z
  .string()
  .regex(/^(?:0|[1-9][0-9]*)$/)
  .refine(value => BigInt(value) <= (1n << 63n) - 1n);
const settings = {
  max_execution_time: 30,
  max_threads: 2,
  max_result_rows: '2',
};
const physical = z.object({
  uuid: z.string().uuid(),
  engine: z.enum(['MergeTree', 'ReplacingMergeTree']),
  create_table_query: z.string(),
  type: z.literal('DateTime64(9)'),
  default_kind: z.literal('MATERIALIZED'),
  default_expression: z.string(),
});

/** Read both cutoffs from the storage server; sender and application clocks
 * cannot make new receipts eligible. A finite admission window confines late
 * delivery of an uncertain request after an operator reconciles its fence.
 */
export async function readHotRetentionClock(
  client: Client,
  retentionDays: number,
) {
  z.number().int().min(1).max(3650).parse(retentionDays);
  const result = await client.query({
    query:
      'SELECT toString(toUnixTimestamp64Nano(now64(9))) AS nowNanos, toString(toUnixTimestamp64Nano(now64(9)-toIntervalDay({days:UInt32}))) AS cutoffNanos, toString(toUnixTimestamp64Nano(now64(9)+INTERVAL 15 SECOND)) AS validUntilNanos',
    query_params: { days: retentionDays },
    clickhouse_settings: settings,
    format: 'JSONEachRow',
  });
  return z
    .array(
      z.object({
        nowNanos: decimal,
        cutoffNanos: decimal,
        validUntilNanos: decimal,
      }),
    )
    .length(1)
    .parse(await result.json())[0]!;
}

async function verifyTable(
  client: Client,
  input: HotRetentionPhysicalAuthority,
) {
  buildHotRetentionCommand(input);
  const result = await client.query({
    query: `SELECT toString(t.uuid) AS uuid, t.engine, t.create_table_query,
      c.type, c.default_kind, c.default_expression FROM system.tables AS t
      INNER JOIN system.columns AS c ON t.database=c.database AND t.name=c.table
      WHERE t.database={database:String} AND t.name={table:String}
        AND c.name='__clicksec_received_at' LIMIT 2`,
    query_params: { database: input.database, table: input.table },
    clickhouse_settings: settings,
    format: 'JSONEachRow',
  });
  const rows = z
    .array(physical)
    .length(1)
    .safeParse(await result.json());
  const table = rows.success ? rows.data[0] : undefined;
  if (
    !table ||
    table.uuid !== input.tableUuid ||
    hasHotTableTtl(table.create_table_query) ||
    table.default_expression.replaceAll(/\s/g, '') !== 'now64(9)'
  )
    throw new Error('Retention physical table authority changed');
}

/** The durable journal must commit before this function is called. A request
 * already marked submitted is recovered through inspection, never this seam.
 */
export async function submitPhysicalHotRetention(
  client: Client,
  input: HotRetentionPhysicalAuthority,
) {
  await verifyTable(client, input);
  await client.command(buildHotRetentionCommand(input));
}

export type HotRetentionReceipt =
  | { state: 'complete'; expiredRows: '0'; mutationId: string }
  | { state: 'drained'; expiredRows: string; mutationId?: string }
  | { state: 'unresolved' };

/** An absent mutation is not a completion receipt. Once its server-clock
 * window has expired, synchronously drain that exact query and verify there
 * are no registered requests or unfinished mutations before permitting a new
 * attempt. A still-delayed request then evaluates its deadline as false.
 */
export async function inspectHotRetentionAttempt(
  client: Client,
  input: HotRetentionPhysicalAuthority,
): Promise<HotRetentionReceipt> {
  const command = buildHotRetentionCommand(input);
  await verifyTable(client, input);
  const clockResult = await client.query({
    query: 'SELECT toString(toUnixTimestamp64Nano(now64(9))) AS nowNanos',
    clickhouse_settings: settings,
    format: 'JSONEachRow',
  });
  const now = z
    .array(z.object({ nowNanos: decimal }))
    .length(1)
    .parse(await clockResult.json())[0]!.nowNanos;
  const expired = BigInt(now) >= BigInt(input.validUntilNanos);
  if (expired) {
    await client.command({
      query: 'KILL QUERY WHERE query_id={marker:String} SYNC',
      query_params: { marker: command.query_id },
      clickhouse_settings: settings,
    });
    const processes = await client.query({
      query:
        'SELECT toString(count()) AS active FROM system.processes WHERE query_id={marker:String}',
      query_params: { marker: command.query_id },
      clickhouse_settings: settings,
      format: 'JSONEachRow',
    });
    if (
      z
        .array(z.object({ active: z.literal('0') }))
        .length(1)
        .safeParse(await processes.json()).success === false
    )
      return { state: 'unresolved' };
  }
  const result = await client.query({
    query: `SELECT m.mutation_id, m.command, m.is_done, m.parts_to_do, m.latest_fail_reason,
      toString(t.uuid) AS table_uuid FROM system.mutations AS m
      INNER JOIN system.tables AS t ON t.database=m.database AND t.name=m.table
      WHERE m.database={database:String} AND position(m.command,{marker:String})>0 LIMIT 2`,
    query_params: { database: input.database, marker: command.query_id },
    clickhouse_settings: settings,
    format: 'JSONEachRow',
  });
  const rows = z
    .array(z.unknown())
    .max(2)
    .parse(await result.json());
  const observation = observeHotRetentionMutation(
    rows,
    command.query_id,
    input.tableUuid,
  );
  if (observation.state === 'unresolved' && (rows.length !== 0 || !expired))
    return { state: 'unresolved' };
  // Recheck authority after drain/observation. A replacement is neither a
  // completion receipt nor permission to repair by the familiar table name.
  await verifyTable(client, input);
  const count = await client.query({
    query: `SELECT toString(count()) AS expiredRows FROM ${input.database}.${input.table}
      WHERE __clicksec_received_at < fromUnixTimestamp64Nano({cutoff:Int64})`,
    query_params: { cutoff: input.cutoffNanos },
    clickhouse_settings: settings,
    format: 'JSONEachRow',
  });
  const expiredRows = z
    .array(z.object({ expiredRows: decimal }))
    .length(1)
    .parse(await count.json())[0]!.expiredRows;
  if (observation.state === 'complete' && expiredRows === '0')
    return {
      state: 'complete',
      expiredRows,
      mutationId: observation.mutationId,
    };
  return expired
    ? {
        state: 'drained',
        expiredRows,
        ...(observation.state === 'complete'
          ? { mutationId: observation.mutationId }
          : {}),
      }
    : { state: 'unresolved' };
}
