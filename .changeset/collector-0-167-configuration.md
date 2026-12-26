---
'@hyperdx/api': patch
'@hyperdx/otel-collector': patch
---

Prepare for Collector 0.167.0.
Generated configurations now name two settings whose defaults change in 0.167.0:
one ClickHouse result per request, and Kubernetes cluster metrics every 10
seconds. Collector 0.155.0 behaves as before with both. Configurations also no
longer need a Prometheus address to be set, and log text in braces that is not
JSON passes through without a warning.
