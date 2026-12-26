# Native independent archive writer

> **Switched off.** The `lake-firehose` destination cannot be added, turned on
> or sent to a collector. Stored pipelines that have one still load. See the
> [decision](native-delivery-decision.md). This page describes the code that is
> kept in case issue #66 brings it back.

The `lake-firehose` destination carries native OTLP through the maintained Kafka
exporter and maintained Iceberg Connect writer. Its explicit
`clicksec-otlp-archive.v1` family has seven fixed tables, distinct from the
historical flat log family. The compiler derives team and pipeline topics,
namespace and object prefix from authenticated ownership. Callers do not choose
those values.

Every record preserves one complete OTLP record or point as `otlp_json`,
including resource/scope metadata and schema URLs, typed attributes, nanosecond
timestamps, trace events/links and all five metric families. OTLP JSON retains
64-bit integers as strings. The payload digest covers its exact bytes. UTC
`event_day` is an identity partition; age alone does not authorize deletion.

Logs preserve canonical event ID v1 or known transport v0. Spans preserve
transport v0. Metric points use `clicksec.otlp-archive-point.v1` over the
complete typed point, table and identical-point ordinal within the input batch.
Physical Kafka topic, partition and offset are additional provenance. A point ID
alone does not establish uniqueness across repeated batches.

The native connector emits byte bodies so maintained Kafka raw encoding forwards
a JSON object unchanged. A string body would be JSON-quoted and rejected by
Connect's record transforms. Every input is validated before delivery, with
10,000 records, 32 MiB total and 512 KiB per message admitted. Delivery errors
after an accepted record can require reconciliation of physical Kafka
provenance.

Native source logs use their terminal delivery queue. Encoded native spans and
metric points use a separate durable physical log queue. Product delivery status
reports archive records and observes every queue. Pipeline mutations requiring
an unadmitted non-log terminal receipt are refused with a specific reason
pending that capability.

Catalog admission precreates every owned table, verifies its exact schema,
format version, location and UTC partition, and disables Connect automatic table
creation and schema evolution. Catalog long values never pass through unsafe
JavaScript numbers. A prepared snapshot retention intent binds the owner, table
UUID, observed snapshot and deterministic tag before mutation. Exact tag
observation reconciles a lost acknowledgement. The returned
`protectedObjectVersions: false` means a tag alone cannot admit public legal
hold or immutable original reads.

## Past verification

On 6 October 2026 a test ran a real managed tenant and collector pipeline
through Kafka, Iceberg Connect, Lakekeeper and object storage, and checked the
stored contents of all seven tables. That test went with the native delivery
code, so it can no longer be run. Connect is still built by
`scripts/clicksec/build-iceberg-connect.sh` from the exact maintained source and
checksum-verified runtime ZIP.

Authenticated authoring has a separate disposable MongoDB replica-set proof:

```sh
cd packages/api
CLICKSEC_LAKE_PIPELINE_PERSISTENCE_LIVE=true JEST_RETRY_TIMES=0 \
  yarn jest --config jest.lakePipeline.config.js --runInBand
```

The proof uses real API-key authentication, role authorization, public pipeline
create/read/edit/list routes and transaction history. It persists all three
signals, TLS brokers and a SCRAM secret reference, verifies a safe rename and
refuses another team's reader. Its Mongo container is uniquely named and removed
on completion. This regression reproduced Mongo's missing destination-kind
admission before the schema fix; it does not establish durable catalog
enrollment.

## Remaining delivery gates

Durable product catalog/Connect enrollment, native immutable original object
version inventory, published native snapshot export/query/replay/restore,
restart and outage reconciliation, admitted schema evolution, held compaction
and independent native snapshot open-reader proofs remain required. Existing
small-profile native Parquet manifest v2 export and restore is a separate
implemented product path. Native independent writer verification does not
complete these remaining gates.

Maintained ClickHouse scalar number metric columns are Float64. Their exact
stored values are archived by the small profile, while exact SDK integer values
require separately admitted native original payload storage. Scalar query
compatibility must not be presented as exact integer preservation.
