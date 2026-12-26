---
'@hyperdx/otel-collector': patch
---

Retry unacknowledged lifecycle events from their durable raw anchor after exporter retry exhaustion and restart during a destination outage. Acknowledge durable admission independently of remote delivery so active exports can cancel during graceful shutdown. Retain permanent failures while allowing later valid records, bound retry backoff and memory copying, and serialize overlapping drains.
