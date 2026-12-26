-- +goose Up
-- Phase 8 keeps the existing table authoritative and adds trusted identity
-- projections used by the shared query-time exact-read expression. Legacy rows
-- retain an empty identity and therefore remain one-for-one visible. Stamped
-- rows are selected once per tenant/event at read time, independent of merge
-- timing. Removing the source capability returns the unchanged ordinary reader.
ALTER TABLE ${DATABASE}.otel_logs
  ADD COLUMN IF NOT EXISTS `__clicksec_event_id` String MATERIALIZED LogAttributes['clicksec.event_id'],
  ADD COLUMN IF NOT EXISTS `__clicksec_team_id` String MATERIALIZED LogAttributes['clicksec.team_id'],
  ADD COLUMN IF NOT EXISTS `__clicksec_identity_version` LowCardinality(String) MATERIALIZED LogAttributes['clicksec.event_id_version'],
  ADD COLUMN IF NOT EXISTS `__clicksec_content_hash` String MATERIALIZED hex(SHA256(toString(tuple(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, mapFilter((key, _value) -> NOT has(['service.instance.id','clicksec.event_id','clicksec.event_id_version','clicksec.team_id','clicksec.replay_command_id'], key), LogAttributes), EventName)))),
  ADD COLUMN IF NOT EXISTS `__clicksec_ingest_version` UInt64 DEFAULT toUnixTimestamp64Nano(now64(9));

-- Alert rules pick logs by arrival time. The table is sorted by event time, so
-- without this index they would read all of it. To undo it, drop the index.
-- The Go migrate step fills it for logs that are already stored.
ALTER TABLE ${DATABASE}.otel_logs
  ADD INDEX IF NOT EXISTS idx_clicksec_arrival `__clicksec_ingest_version` TYPE minmax GRANULARITY 1;

-- No destructive Down is intentional: the additive columns do not rewrite
-- source rows and ordinary readers ignore them.

-- Materialise the added columns into the parts that predate them.
--
-- OBSERVED on the deployment 2026-09-10: after the columns were added to a
-- table the legacy exporter had created, every query naming a `__clicksec_*`
-- column failed for the pre-existing part with
--
--   Code 43. Illegal types of arguments: Map(Nothing, Nothing), String for
--   function arrayElement: In scope ([] AS LogAttributes)['clicksec.event_id']
--
-- ClickHouse computes a MATERIALIZED column on read for parts written before it
-- existed, and for that part it supplied an empty untyped map for
-- `LogAttributes` instead of the column's real value. The column was therefore
-- not merely empty for those rows: the whole SELECT errored, including the
-- case-evidence resolver. Presence of a column is not readability of it.
--
-- `MATERIALIZE COLUMN` repaired it in place with no row loss (1285/1285 kept).
-- The cause is the default setting `optimize_functions_to_subcolumns`: reading
-- the added column from a part that does not store it then loses the type of
-- `LogAttributes`. The same query works with that setting off. So until the
-- column is written into the old parts, queries that name it can fail.
--
-- Physical repair cannot live in this WithNoVersioning() seed: ClickHouse
-- schedules another mutation when MATERIALIZE COLUMN is reissued even after the
-- prior repair completed. The Go migrate boundary looks at which active parts
-- lack a column and which rewrites ClickHouse has already accepted, and asks
-- only for the rest. It does not wait: ClickHouse finishes the rewrite in the
-- background while the collector accepts logs.
