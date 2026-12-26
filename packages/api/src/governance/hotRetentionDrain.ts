import type { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { z } from 'zod';

import type { HotRetentionPhysicalAuthority } from '@/governance/hotRetentionPhysical';
import {
  buildHotRetentionCommand,
  observeHotRetentionMutation,
} from '@/governance/hotRetentionSql';

type NativeClient = ReturnType<typeof createNativeClient>;
export interface RetentionDrainClient {
  query(
    args: Parameters<NativeClient['query']>[0],
  ): Promise<{ json(): Promise<unknown> }>;
  command(args: Parameters<NativeClient['command']>[0]): Promise<unknown>;
}

export async function observeHotRetentionDrain(
  client: RetentionDrainClient,
  input: HotRetentionPhysicalAuthority,
  signal?: AbortSignal,
) {
  const command = buildHotRetentionCommand(input);
  const clickhouse_settings = {
    max_execution_time: 5,
    max_threads: 1,
    max_result_rows: '2',
  };
  const clock = await client.query({
    query: 'SELECT toString(toUnixTimestamp64Nano(now64(9))) AS nowNanos',
    clickhouse_settings,
    format: 'JSONEachRow',
    abort_signal: signal,
  });
  const observedClock = z
    .array(
      z.object({
        nowNanos: z
          .string()
          .regex(/^(?:0|[1-9][0-9]{0,18})$/)
          .refine(value => BigInt(value) <= (1n << 63n) - 1n),
      }),
    )
    .length(1)
    .parse(await clock.json())[0]!.nowNanos;
  if (BigInt(observedClock) < BigInt(input.validUntilNanos)) return false;
  await client.command({
    query: 'KILL QUERY WHERE query_id={marker:String} SYNC',
    query_params: { marker: command.query_id },
    clickhouse_settings,
    abort_signal: signal,
  });
  const processes = await client.query({
    query:
      'SELECT toString(count()) AS active FROM system.processes WHERE query_id={marker:String}',
    query_params: { marker: command.query_id },
    clickhouse_settings,
    format: 'JSONEachRow',
    abort_signal: signal,
  });
  if (
    !z
      .array(z.object({ active: z.literal('0') }))
      .length(1)
      .safeParse(await processes.json()).success
  )
    return false;
  // Inspect the exact marker across databases so renaming/moving the original
  // UUID cannot hide a still-running mutation. A dropped table needs no row
  // completion claim; the expired window and drained request prevent new work.
  const mutations = await client.query({
    query: `SELECT m.mutation_id, m.command, m.is_done, m.parts_to_do, m.latest_fail_reason,
      toString(t.uuid) AS table_uuid FROM system.mutations AS m
      LEFT JOIN system.tables AS t ON t.database=m.database AND t.name=m.table
      WHERE position(m.command,{marker:String})>0 LIMIT 2`,
    query_params: { marker: command.query_id },
    clickhouse_settings,
    format: 'JSONEachRow',
    abort_signal: signal,
  });
  const rows = z
    .array(z.unknown())
    .max(2)
    .parse(await mutations.json());
  return (
    rows.length === 0 ||
    observeHotRetentionMutation(rows, command.query_id, input.tableUuid)
      .state === 'complete'
  );
}
