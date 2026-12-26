---
'@hyperdx/otel-collector': patch
---

Collector startup no longer waits while ClickHouse writes new columns into stored
logs, and no longer asks for that work again after an interrupted start or when
two collectors start together. Only the columns and partitions that need it are
rewritten.
