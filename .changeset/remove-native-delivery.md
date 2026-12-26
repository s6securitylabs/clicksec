---
'@hyperdx/api': minor
'@hyperdx/app': minor
'@hyperdx/otel-collector': minor
---

Remove the native delivery code, which was never switched on. Ordinary
pipelines, replay, small archives and managed teams are unchanged, and records
written by the old code still load. The `lake-firehose` destination can no
longer be added, turned on or sent to a collector.
