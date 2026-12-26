---
'@hyperdx/otel-collector': patch
---

Admit SDK log events whose source instance identity is carried in OTLP resource
attributes, preserving raw attribute placement and existing record-based event
identities across durable fanout and recovery.
