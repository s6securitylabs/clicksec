---
'@hyperdx/otel-collector': patch
---

Keep one durable lifecycle event when equivalent OTLP log maps arrive in a different key order. Preserve the original payload of queued events, reject ambiguous duplicate keys, and continue refusing genuine identity collisions.
