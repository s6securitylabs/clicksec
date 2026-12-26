---
'@hyperdx/api': patch
'@hyperdx/otel-collector': patch
---

Add an opt-in server-owned mapping from authenticated OpAMP teams to restricted
ClickHouse writer endpoints, databases, and credentials. Managed writer offers
fail closed when `CLICKSEC_MANAGED_WRITER_ENABLED` or
`CLICKSEC_MANAGED_WRITER_BINDINGS_FILE` is invalid or unavailable. Version 5
managed contracts bind the baseline writer pipelines and reserve ClickHouse
exporters and reject normalized component aliases so overlays cannot redirect
the selected writer. Managed offers pin exporter schema creation off and give
each baseline ClickHouse exporter a distinct persistent queue under the
collector role and authenticated team. The managed contract protects the queue
storage definitions so an overlay cannot redirect them. Managed writer offers
also remove the shared PromQL remote-write pipeline and external ClickHouse
metrics scrape, retaining only the Collector's local self-metrics scrape. The
final merged configuration guard rejects the shared `metrics/promql` pipeline
and every `prometheusremotewrite` exporter for managed writers before receivers
start, while preserving independently named custom metrics pipelines.
Pinning schema creation off prevents the restricted writer from inheriting an
ambient DDL setting, while the Collector guard leaves baseline processor lists
to the trusted bootstrap/operator merge only when the contract deliberately
leaves that field unmanaged.
The API and Collector guard must be upgraded together because managed
configuration contracts now use version 5.
