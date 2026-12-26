# Native OTLP archive encoder

`clicksec_archive` converts native logs, spans and metric points into bounded
JSON log records for the maintained Kafka exporter. It does not replace Kafka
delivery, Connect commits, Iceberg snapshot maintenance or Parquet readers.

Each record declares `clicksec-otlp-archive.v1` and preserves one complete
native OTLP payload in `otlp_json`, including resource/scope metadata, schema
URLs, nanosecond timestamps, typed attributes, trace events and links, metric
temporality, exemplars and histogram/exponential histogram/summary state.
The payload SHA-256 covers the exact encoded OTLP JSON bytes. Large integer
values remain strings in that JSON according to the OTLP JSON contract.
The derived UTC `event_day` partitions the owned Iceberg tables while the
original unsigned nanoseconds remain exact. Partition age does not authorize
data expiration.

The compiler supplies authenticated `team_id` and `pipeline_id`. Every log,
span or point must carry matching trusted markers after input sanitation.
Caller-selected routing metadata is replaced. Producer topics have the form
`clicksec.<signal>.otlp.v1.<team-token>.<pipeline-token>`; the historical flat
archive topic family is distinct.

Logs retain `clicksec.event-id.v1` or the existing
`clicksec.transport-id.v0`; spans retain transport v0. Native metric points
use `clicksec.otlp-archive-point.v1`, derived from the full typed payload,
signal table and ordinal of an identical point within the input batch.
This ordinal preserves duplicate points within a batch. Kafka topic,
partition and offset provide separate physical provenance across batches;
the point identity alone does not establish global uniqueness.

The admitted defaults are 10,000 records, 32 MiB per input and 512 KiB per
encoded record. Record count is checked before copying payloads, and byte
limits are checked after each encoded record. Metric extraction copies only
the current point and its full metric metadata, so allocation growth remains
linear in the number of points. The encoder validates the whole input before invoking the
next consumer, so ownership, identity or size errors have no partial output.
The maintained Kafka exporter uses raw encoding, TLS verification, durable
queues and acknowledgements from all in-sync replicas. Logical native
signals produce physical log records, and delivery metrics must use that
physical unit.

The product config separates the source-log terminal queue from the queue
used by encoded spans and metric points.

Run this module's round-trip and ownership tests with `go test -race ./...`. These
tests check the encoder only. They do not show that records reach a catalog.
