import type { ClickhouseClient } from '@hyperdx/common-utils/dist/clickhouse/node';
import { getMetadata } from '@hyperdx/common-utils/dist/core/metadata';
import { timeFilterExpr } from '@hyperdx/common-utils/dist/core/renderChartConfig';
import { serializeError } from 'serialize-error';

import type { Source } from '@/storage/sources';
import logger from '@/utils/logger';

const DAY = 24 * 60 * 60_000;
type Table = {
  client: ClickhouseClient;
  source: Pick<Source, 'from' | 'timestampValueExpression'>;
  connectionId: string;
};

const ask = async <T>(
  { client, source, connectionId }: Table,
  query: string,
  params: Record<string, unknown> = {},
) =>
  (
    await client
      .query<'JSON'>({
        query,
        query_params: {
          db: source.from.databaseName,
          table: source.from.tableName,
          ...params,
        },
        connectionId,
        format: 'JSON',
      })
      .then(result => result.json<T>())
  ).data;

/** How long the table keeps its logs, from its definition. */
export function retentionMs(createTable: string): number | undefined {
  const ttl = /\bTTL\b(.*?)(?:\bSETTINGS\b|$)/s.exec(createTable)?.[1] ?? '';
  const found =
    /toInterval(Hour|Day|Week|Month)\((\d+)\)/i.exec(ttl) ??
    /INTERVAL\s+(\d+)\s+(HOUR|DAY|WEEK|MONTH)/i.exec(ttl);
  if (!found) return;
  const [amount, unit] = /^\d/.test(found[1])
    ? [Number(found[1]), found[2]]
    : [Number(found[2]), found[1]];
  const unitMs = { hour: DAY / 24, day: DAY, week: 7 * DAY, month: 31 * DAY };
  return amount * unitMs[unit.toLowerCase() as keyof typeof unitMs];
}

const isColumn = (expression: string | undefined): expression is string =>
  /^`?\w+`?$/.test(expression ?? '');

/**
 * Whether the logs of the day of `at` have been deleted, and when the next day
 * begins. The table is divided by day. A day that has no data and is older than
 * the table keeps its logs was deleted. A younger day without data got no logs.
 * One log with a wrong old date makes only its own day look stored.
 */
export async function deletedUntil(
  table: Table,
  at: Date,
): Promise<Date | undefined> {
  const { client, source, connectionId } = table;
  if (!source.from?.tableName || !isColumn(source.timestampValueExpression))
    return;
  const metadata = await getMetadata(client).getTableMetadata({
    databaseName: source.from.databaseName,
    tableName: source.from.tableName,
    connectionId,
  });
  const keep = retentionMs(metadata?.create_table_query ?? '');
  if (keep === undefined || at.getTime() > Date.now() - keep) return;
  const parts = await ask<{ rows: string | number }>(
    table,
    `EXPLAIN ESTIMATE SELECT count() FROM {db:Identifier}.{table:Identifier} WHERE toDate(${source.timestampValueExpression}) = toDate(fromUnixTimestamp64Milli({at:Int64}))`,
    { at: at.getTime() },
  );
  if (parts.some(({ rows }) => Number(rows) > 0)) return;
  const [next] = await ask<{ at: string | number }>(
    table,
    'SELECT toUnixTimestamp(toStartOfDay(fromUnixTimestamp64Milli({at:Int64})) + INTERVAL 1 DAY) AS at',
    { at: at.getTime() },
  );
  return new Date(Number(next.at) * 1000);
}

/** Whether the table holds any log of this time, or nothing if unknown. */
export async function hasLogs(
  table: Table,
  dateRange: [Date, Date],
): Promise<boolean | undefined> {
  const { client, source, connectionId } = table;
  if (!source.from?.tableName || !isColumn(source.timestampValueExpression))
    return;
  try {
    // The same condition as in a search. It also has the time in the form by
    // which the table is sorted, without which ClickHouse reads far more.
    const time = await timeFilterExpr({
      connectionId,
      databaseName: source.from.databaseName,
      tableName: source.from.tableName,
      timestampValueExpression: source.timestampValueExpression,
      dateRange,
      dateRangeStartInclusive: true,
      dateRangeEndInclusive: false,
      metadata: getMetadata(client),
    });
    const rows = await ask(
      table,
      `SELECT 1 FROM {db:Identifier}.{table:Identifier} WHERE ${time.sql} LIMIT 1`,
      time.params,
    );
    return rows.length > 0;
  } catch (error) {
    // ClickHouse refuses a long time with many logs before it looks for one.
    // This is only a remark in the summary, so never hold that up.
    logger.warn(
      { error: serializeError(error) },
      'Could not see whether any logs are stored for a missed period',
    );
    return;
  }
}
