---
'@hyperdx/api': patch
'@hyperdx/app': patch
'@hyperdx/common-utils': patch
'@hyperdx/otel-collector': patch
---

Preserve source-specific destinations and add bounded conditional log routes with ordered matching and deduplicated fanout. Persist exact lifecycle destination obligations with the original event before retry, preserve trusted pipeline provenance, and add fixed JSON, authentication and network parsing plus OCSF 1.8.0 semantic mapping presets. Escape managed writer literals during Collector expansion and disable automatic TTL for governed managed writers.
