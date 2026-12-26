---
'@hyperdx/api': minor
'@hyperdx/otel-collector': minor
---

The edge collector writes logs to disk before it says they are accepted, and the
queues hold about an hour of a busy installation. Logs with a time far from now
are set aside in a table of their own, so an import of old logs can no longer
stop storage.
