# ClickSec

ClickSec is a vendor-neutral telemetry pipeline, logging, and security platform
built on the ClickStack open-source stack. It extends HyperDX instead of
reimplementing its search, visualization, dashboard, alerting, query, or design
systems.

ClickSec has two storage contracts:

- ClickHouse is the native, indexed, interactive backend for security search,
  logs, metrics, traces, investigations, detections, and dashboards.
- S3-compatible object storage contains durable Parquet data for firehose,
  archive, replay, and open lake access. An Iceberg catalog is the preferred
  table layer when schema evolution and transactional lake operations are
  required.

Collection and delivery remain vendor-neutral. ClickSec uses OpenTelemetry
Collector agents and gateways to receive, process, route, and export data. It
must support non-OTLP inputs and non-ClickHouse outputs through maintained
OpenTelemetry components rather than proprietary wire protocols.

Two older design documents explain why it is built this way:
[architecture](docs/clicksec/history/architecture.md) and
[upstream policy](docs/clicksec/history/upstream-policy.md). They are kept for
their reasons; where they differ from the code or the other documents, those
are right.
