---
'@hyperdx/otel-collector': patch
---

Remove caller replay command markers from the reference ClickHouse log pipeline after JSON body enrichment, so baseline logs cannot masquerade as application replay receipts. Preserve ordinary extracted and source attributes.
