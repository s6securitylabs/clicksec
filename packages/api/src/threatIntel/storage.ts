import { createHash } from 'node:crypto';

import { createNativeClient } from '@hyperdx/common-utils/dist/clickhouse/node';

import {
  CLICKHOUSE_HOST,
  CLICKHOUSE_PASSWORD,
  CLICKHOUSE_USER,
  THREAT_INTEL,
} from '@/config';
import { clearExportCache } from '@/threatIntel/exportCache';
import type {
  ExportIndicator,
  Indicator,
  IndicatorType,
} from '@/threatIntel/indicators';

const isEnabled = () => Boolean(THREAT_INTEL.url || THREAT_INTEL.edlToken);

export function indicatorClient() {
  if (!isEnabled()) throw new Error('Threat intelligence is disabled');
  // This shared table uses operator credentials, never a user-selected source
  // or per-team telemetry reader. Require an explicit server endpoint.
  if (!CLICKHOUSE_HOST)
    throw new Error(
      'Threat intelligence ClickHouse connection is not configured',
    );
  return createNativeClient({
    url: CLICKHOUSE_HOST,
    username: CLICKHOUSE_USER,
    password: CLICKHOUSE_PASSWORD,
    request_timeout: 30000,
    log: { level: 127 },
    clickhouse_settings: {
      date_time_input_format: 'best_effort',
      date_time_output_format: 'iso',
      session_timezone: 'UTC',
    },
  });
}

// Set once the CREATE has succeeded in this process. The table is never
// dropped by the application, so repeating the CREATE on every export request
// only added a metadata round trip to each one.
let indicatorTableReady = false;
/** For tests that simulate a fresh process. */
export function resetIndicatorTableBootstrap() {
  indicatorTableReady = false;
}

/** Shared intelligence has its own bootstrap, outside managed telemetry and
 * collector seeds (which the single-node profile deliberately skips).
 * Keep this definition compatible with seed 00016 for existing installations.
 */
export async function ensureIndicatorTable(
  client: ReturnType<typeof indicatorClient>,
) {
  if (!isEnabled() || indicatorTableReady) return;
  try {
    await client.command({
      query: `CREATE TABLE IF NOT EXISTS default.threat_indicators
      (
        value String,
        type LowCardinality(String),
        source LowCardinality(String),
        tags Array(String),
        confidence UInt8,
        first_seen DateTime64(3, 'UTC'),
        last_seen DateTime64(3, 'UTC'),
        expires_at DateTime64(3, 'UTC'),
        ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
        misp_event_id String,
        misp_attribute_uuid String,
        to_ids Bool
      )
      ENGINE = ReplacingMergeTree(last_seen)
      ORDER BY (type, value, source)
      TTL toDateTime(expires_at) + INTERVAL 7 DAY DELETE`,
    });
    indicatorTableReady = true;
  } catch {
    throw new Error('Threat intelligence table bootstrap failed');
  }
}

export async function writeIndicators(
  client: ReturnType<typeof indicatorClient>,
  rows: Indicator[],
) {
  if (!isEnabled() || !rows.length) return;
  try {
    await client.insert({
      table: 'default.threat_indicators',
      values: rows,
      format: 'JSONEachRow',
    });
  } catch (error) {
    indicatorTableReady = false;
    throw error;
  }
  // Exports built before this write are stale. Ingestion usually runs in a
  // separate task process, so the cache also expires on its own shortly.
  clearExportCache();
}

// Where each bounded MISP run should continue. One row per source scope; the
// newest row wins. Losing it only means the next run starts at page 1 again.
const CURSOR_TABLE = 'default.threat_intel_ingest_cursors';

/** A page number is only meaningful for the same source, query and page size. */
export function ingestCursorScope(config: {
  source: string;
  url: string;
  window: string;
  pageSize: number;
  maxIndicators?: number;
}) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        config.source,
        config.url,
        config.window,
        Math.min(config.pageSize, config.maxIndicators ?? config.pageSize),
      ]),
    )
    .digest('hex');
}

export async function ensureIngestCursorTable(
  client: ReturnType<typeof indicatorClient>,
) {
  await client.command({
    query: `CREATE TABLE IF NOT EXISTS ${CURSOR_TABLE}
    (
      scope String,
      next_page UInt32,
      updated_at DateTime64(3, 'UTC') DEFAULT now64(3)
    )
    ENGINE = ReplacingMergeTree(updated_at)
    ORDER BY scope`,
  });
}

/** The saved page for this scope, or 1 when there is none. */
export async function readIngestCursor(
  client: ReturnType<typeof indicatorClient>,
  scope: string,
) {
  const result = await client.query({
    query: `SELECT next_page FROM ${CURSOR_TABLE} FINAL
      WHERE scope = {scope:String} LIMIT 1`,
    query_params: { scope },
    format: 'JSONEachRow',
  });
  const [row] = await result.json<{ next_page: number | string }>();
  const page = Number(row?.next_page);
  return Number.isSafeInteger(page) && page >= 1 ? page : 1;
}

export async function writeIngestCursor(
  client: ReturnType<typeof indicatorClient>,
  scope: string,
  nextPage: number,
) {
  await client.insert({
    table: CURSOR_TABLE,
    values: [{ scope, next_page: nextPage }],
    format: 'JSONEachRow',
  });
}

export type IndicatorFilters = {
  source?: string;
  minConfidence: number;
  max: number;
  types: IndicatorType[];
};
export async function queryIndicators(
  filters: IndicatorFilters,
): Promise<ExportIndicator[]> {
  const client = indicatorClient();
  try {
    await ensureIndicatorTable(client);
    const result = await client.query({
      query: `WITH argMax(tuple(i.type, i.source, i.confidence, i.first_seen, i.last_seen, i.expires_at),
        tuple(i.confidence, i.last_seen, i.source, i.type)) AS chosen
        SELECT i.value AS value, chosen.1 AS type, chosen.2 AS source, chosen.3 AS confidence,
          chosen.4 AS first_seen, chosen.5 AS last_seen, chosen.6 AS expires_at,
          max(i.ingested_at) AS ingested_at
        FROM default.threat_indicators AS i FINAL
        WHERE i.expires_at > now64(3) AND i.to_ids = true
          AND ({source:String} = '' OR i.source = {source:String})
          AND i.confidence >= {minConfidence:UInt8} AND i.type IN {types:Array(String)}
        GROUP BY i.value ORDER BY i.value LIMIT {max:UInt32}`,
      query_params: { ...filters, source: filters.source ?? '' },
      format: 'JSONEachRow',
    });
    return await result.json<ExportIndicator>();
  } catch {
    // A restored or rebuilt ClickHouse volume may no longer have the table.
    // Retry the idempotent bootstrap on the next request.
    indicatorTableReady = false;
    throw new Error('Threat intelligence query failed');
  } finally {
    await client.close();
  }
}
