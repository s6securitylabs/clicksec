---
'@hyperdx/otel-collector': patch
'@hyperdx/api': patch
'@hyperdx/app': patch
---

Update the OpenTelemetry Collector and its supervisor from 0.155.0 to 0.167.0.
Records waiting in an on-disk queue and the identity of enrolled collectors are
kept. Update the app before the Collectors, and go back in the other order.
