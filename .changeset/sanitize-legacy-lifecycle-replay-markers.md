---
'@hyperdx/otel-collector': patch
---

Remove caller replay command markers from decoded lifecycle delivery copies, including durable log records queued by an older Collector. Preserve the persisted raw obligation and retry identity while preventing old markers from reaching managed destinations.
