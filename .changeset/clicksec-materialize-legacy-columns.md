---
'@hyperdx/otel-collector': patch
---

Materialise the added `__clicksec_*` and `__hdx_materialized_*` columns into
parts that predate them. On a table the legacy exporter created, an added
`MATERIALIZED` column could be present in `system.columns` and still make every
query naming it fail, because ClickHouse computes it on read for older parts.
The schema seed now pairs each `ADD COLUMN` with a `MATERIALIZE COLUMN`, which
is a no-op once every part carries the column.
