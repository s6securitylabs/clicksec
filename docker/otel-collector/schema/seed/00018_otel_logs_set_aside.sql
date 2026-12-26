-- +goose Up
-- Logs whose time is far from now, such as an import of last year or a device
-- with a broken clock. The collector sends them here and not to otel_logs, where
-- one insert over many days can be refused. See docs/clicksec/old-logs.md.
--
-- The table is split by the day a log arrived, so one insert is one part. A log
-- goes after the usual number of days, counted from its arrival.
CREATE TABLE IF NOT EXISTS ${DATABASE}.otel_logs_set_aside AS ${DATABASE}.otel_logs
ENGINE = MergeTree
PARTITION BY toDate(fromUnixTimestamp64Nano(toInt64(__clicksec_ingest_version), 'UTC'))
ORDER BY (ServiceName, Timestamp)
TTL toDateTime(fromUnixTimestamp64Nano(toInt64(__clicksec_ingest_version), 'UTC')) + ${TABLES_TTL}
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1;

-- The collector writes to this one. It passes rows on and stores nothing.
CREATE TABLE IF NOT EXISTS ${DATABASE}.otel_logs_set_aside_in AS ${DATABASE}.otel_logs
ENGINE = Null;

-- A broken clock must not fill the disk. Past 2 GiB only the source and the time
-- of a log are kept, so that it still counts.
CREATE MATERIALIZED VIEW IF NOT EXISTS ${DATABASE}.otel_logs_set_aside_mv
TO ${DATABASE}.otel_logs_set_aside AS
WITH (
  SELECT ifNull(sum(bytes_on_disk), 0) >= 2147483648
  FROM system.parts
  WHERE active AND database = '${DATABASE}' AND table = 'otel_logs_set_aside'
) AS full
SELECT
  Timestamp,
  if(full, '', TraceId) AS TraceId,
  if(full, '', SpanId) AS SpanId,
  TraceFlags,
  SeverityText,
  SeverityNumber,
  ServiceName,
  if(full, '', Body) AS Body,
  ResourceSchemaUrl,
  if(full, CAST(map(), 'Map(LowCardinality(String), String)'), ResourceAttributes) AS ResourceAttributes,
  ScopeSchemaUrl,
  if(full, '', ScopeName) AS ScopeName,
  ScopeVersion,
  if(full, CAST(map(), 'Map(LowCardinality(String), String)'), ScopeAttributes) AS ScopeAttributes,
  if(full, CAST(map('clicksec.not_kept', 'true'), 'Map(LowCardinality(String), String)'), LogAttributes) AS LogAttributes,
  if(full, '', EventName) AS EventName,
  __clicksec_ingest_version
FROM ${DATABASE}.otel_logs_set_aside_in;

-- One warning a minute for each source, in the normal log table, so that it shows
-- up in Search. It runs on its own and not inside an insert: if it fails, no log
-- waits for it. It looks at the minute before last, which is complete by then.
CREATE MATERIALIZED VIEW IF NOT EXISTS ${DATABASE}.otel_logs_set_aside_warning_mv
REFRESH EVERY 1 MINUTE APPEND TO ${DATABASE}.otel_logs AS
SELECT
  now64(9) AS Timestamp,
  'warn' AS SeverityText,
  toUInt8(13) AS SeverityNumber,
  'clicksec-collector' AS ServiceName,
  concat(
    toString(logs), ' logs from "', source, '" were set aside. Their times, ',
    toString(oldest), ' to ', toString(newest),
    ', are too far from now. They are in the table otel_logs_set_aside, not in this one, and alert rules do not see them.',
    if(not_kept > 0, concat(' That table is full: ', toString(not_kept), ' of them were counted but not kept.'), '')
  ) AS Body,
  CAST(map(
    'clicksec.set_aside.source', source,
    'clicksec.set_aside.logs', toString(logs),
    'clicksec.set_aside.not_kept', toString(not_kept)
  ), 'Map(LowCardinality(String), String)') AS LogAttributes
FROM
(
  WITH
    toStartOfMinute(now('UTC')) AS this_minute,
    fromUnixTimestamp64Nano(toInt64(__clicksec_ingest_version), 'UTC') AS arrived
  SELECT
    toString(ServiceName) AS source,
    count() AS logs,
    countIf(LogAttributes['clicksec.not_kept'] = 'true') AS not_kept,
    toDate32(min(Timestamp), 'UTC') AS oldest,
    toDate32(max(Timestamp), 'UTC') AS newest
  FROM ${DATABASE}.otel_logs_set_aside
  WHERE toDate(arrived) >= toDate(this_minute - 120)
    AND arrived >= this_minute - 120
    AND arrived < this_minute - 60
  GROUP BY source
  ORDER BY logs DESC
  LIMIT 100
);
