import { z } from 'zod';

import { managedHotTables } from '@/services/provisioning/managedSchema';

const authority = z
  .object({
    database: z.string().regex(/^clicksec_[a-f0-9]{24}_[a-f0-9]{16}$/),
    table: z.enum(managedHotTables),
    tableUuid: z
      .string()
      .uuid()
      .refine(value => value !== '00000000-0000-0000-0000-000000000000'),
    cutoffNanos: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,18})$/)
      .refine(value => BigInt(value) <= (1n << 63n) - 1n),
    validUntilNanos: z
      .string()
      .regex(/^[1-9][0-9]{0,18}$/)
      .refine(value => BigInt(value) <= (1n << 63n) - 1n),
    jobId: z.string().uuid(),
    attemptId: z.string().uuid(),
  })
  .strict();

/** Private worker authority only. The UUID predicate is evaluated on the
 * initiating server before a mutation can affect a same-name replacement.
 * The marker survives in system.mutations for lost-ack reconciliation.
 */
export function buildHotRetentionCommand(raw: unknown) {
  const args = authority.parse(raw);
  const marker = `clicksec-retention:${args.jobId}:${args.attemptId}:${args.table}`;
  return {
    query: `ALTER TABLE ${args.database}.${args.table} DELETE WHERE
      __clicksec_received_at < fromUnixTimestamp64Nano({cutoff:Int64})
      AND (SELECT toString(uuid) FROM system.tables
        WHERE database = {database:String} AND name = {table:String}) = {tableUuid:String}
      AND (SELECT now64(9)) < fromUnixTimestamp64Nano({validUntil:Int64})
      AND {marker:String} = {marker:String}`,
    query_id: marker,
    query_params: {
      database: args.database,
      table: args.table,
      tableUuid: args.tableUuid,
      cutoff: args.cutoffNanos,
      validUntil: args.validUntilNanos,
      marker,
    },
    clickhouse_settings: {
      mutations_sync: '1',
      mutations_execute_subqueries_on_initiator: '1',
      max_execution_time: 30,
      max_threads: 2,
    },
  };
}

const mutation = z.object({
  mutation_id: z.string().min(1).max(256),
  table_uuid: z.string().uuid(),
  command: z.string().max(100_000),
  is_done: z.literal(1),
  parts_to_do: z.union([z.literal(0), z.literal('0')]),
  latest_fail_reason: z.literal(''),
});

/** Absence is not proof of no effect. An uncertain attempt is observed without
 * resubmitting it, and its policy fence remains until a real receipt exists.
 */
export function observeHotRetentionMutation(
  raw: unknown,
  marker: string,
  tableUuid: string,
): { state: 'complete'; mutationId: string } | { state: 'unresolved' } {
  const rows = z.array(mutation).length(1).safeParse(raw);
  const observed = rows.success ? rows.data.at(0) : undefined;
  return observed?.table_uuid === tableUuid && observed.command.includes(marker)
    ? { state: 'complete', mutationId: observed.mutation_id }
    : { state: 'unresolved' };
}
