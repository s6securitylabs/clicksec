---
'@hyperdx/otel-collector': patch
---

Rebind reserved event and tenant metadata on delivery of older durable lifecycle logs. Preserve the original pending raw bytes for retry comparison, and only assert the current event identity version when its canonical digest matches the durable event ID.
