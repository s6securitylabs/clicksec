---
'@hyperdx/api': minor
'@hyperdx/app': minor
---

Add a native OTLP archive destination that preserves logs, spans and all five
metric families through the maintained Kafka exporter and static owned Iceberg
tables. Separate log terminal delivery from encoded trace/metric queues and
report physical archive record units in delivery status. Preserve original
identity versions and typed payloads, with server-derived owner topics and
bounded record validation.
