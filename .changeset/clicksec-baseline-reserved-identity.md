---
'@hyperdx/otel-collector': patch
---

Remove caller-supplied ClickSec tenant, event identity, and replay markers from
reference baseline log, resource, and scope attributes after JSON enrichment
while preserving the raw log body and ordinary attributes.
