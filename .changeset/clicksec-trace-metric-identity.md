---
'@hyperdx/api': patch
---

Fix managed pipelines that carry traces or metrics, which stopped the Collector.

The event identity processor for traces and metrics used transform processor
keys that the pinned Collector does not accept, so applying any managed
pipeline with an OTLP trace/metric route or a host metrics source made the
Collector refuse its whole configuration and stop collecting. Spans are now
stamped through `trace_statements` from fields spans actually have. Metric
data points carry tenant attribution only: a per-point identity attribute
would have split every cumulative series into single points and broken rate
charts. Log identities are unchanged.
