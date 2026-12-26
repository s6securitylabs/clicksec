---
'@hyperdx/api': patch
'@hyperdx/otel-collector': patch
---

Remove caller-provided replay command markers from managed log, trace and metric ingress so managed telemetry cannot act as an application replay receipt. Preserve the shared input, canonical log identity and the trusted direct replay writer's command metadata.
