# Native archive and restore

The default small profile archives telemetry already admitted into ClickHouse.
It depends on successful hot ingestion. Kafka and an Iceberg catalog are not
required for this path. The separate `lake-firehose` destination, which goes
through Kafka and Iceberg, is [switched off](native-firehose.md).

The pipeline archive workspace records a bounded export lifecycle operation,
creates a separate ClickHouse cohort, reads its exact native contents, exports
encrypted Parquet, verifies object checksum and native readback, then publishes
a team/pipeline-bound immutable manifest. Each stage records command intent
before the effect and checkpoints its observed result. Source data, closed
cohorts and partial objects are retained on failures and cancellation; this
feature does not delete them.

New publications use `clicksec-parquet-manifest-v2`. Every object carries its
observed immutable S3 `versionId`, ETag, SHA256 and byte count; both pins are
included in the manifest digest and saved in the lifecycle checkpoint. Search,
case evidence, restart reconciliation and restore read that exact version even
when another version becomes current at the same key. Publication refuses a
store that cannot supply a real version ID. Historical v1 manifests remain
readable with checksum validation, but cannot claim that an unversioned original
is protected from replacement. Destructive retention must refuse those legacy
references until an explicit migration creates protected authority.

Versioned reads use maintained ClickHouse HTTP/Parquet parsing with short-lived
server-signed S3 GET headers. This preserves the exact version query where the
ClickHouse S3 object-storage path otherwise resolves the current key. No object
URL, catalog namespace, credential or snapshot location comes from the caller.

Exports are bounded to 10,000 native records and 32 MiB of decoded content over
at most 31 days. Narrow the time range when a bound is exceeded. Archive reads
verify the whole bounded object and manifest before returning up to 1,000 rows.
Query failure is unavailable; it never becomes an empty successful result.

## Signal contracts

Parquet stores each native ClickHouse column, preserving its native type.
Materialized/alias query projections and ClickSec storage receipt columns are
excluded. An explicit `clicksec-native-archive.v1` envelope identifies the
signal/table, authenticated owner, event time and archive identity.

| Signal  | Native tables                                         | Identity                    | Preserved state                                                                                                                                      |
| ------- | ----------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Logs    | `otel_logs`                                           | `clicksec.event-id.v1`      | Nanosecond timestamp, body, severity, trace/span links, record/resource/scope attributes and event name                                              |
| Traces  | `otel_traces`                                         | `clicksec.transport-id.v0`  | Nanosecond time, duration, parent/span/trace identifiers, status, events, links and attribute maps                                                   |
| Metrics | gauge, sum, histogram, exponential histogram, summary | `clicksec.archive-point.v1` | Native point fields, resources/scopes, units, temporality, monotonicity, flags, exemplars, bounds, buckets, scale, offsets, zero count and quantiles |

Metric identities are outside series labels. They hash the signal table and full
typed native point and include occurrence ordinals for identical points. Two
identical recorded points remain two points. UInt64 values remain exact native
values and are returned as decimal strings by JSON readers. Existing trace IDs
retain their actual transport version; archive does not relabel them as
canonical log IDs.

Every native row must carry authoritative record-level `clicksec.team_id` and
`clicksec.pipeline_id`. Legacy rows without those markers cannot be attributed
to a pipeline and are excluded. Conflicting log/trace identity content fails
closed. Restores preserve the original event time and signal table, and reject
historical targets with automatic TTL or missing receipt columns. Migration
`00012` adds receipt metadata; governance owns removal of managed hot-table TTL.

## Runtime settings

Enable `CLICKSEC_ARCHIVE_WORKER_ENABLED=true` and configure
`CLICKSEC_LAKE_CLICKHOUSE_URL`, its user/password,
`CLICKSEC_LAKE_STORAGE_ENDPOINT`, bucket, access key and secret key.
`CLICKSEC_ARCHIVE_DATABASE` defaults to `default`.
`CLICKSEC_ARCHIVE_COHORT_SECRET` must contain at least 32 secret characters and
remain stable across restarts.

In `docker-compose.reference.yml` the lake reader and the restore sign in as the
ClickHouse user `lake`, with `CLICKSEC_LAKE_CLICKHOUSE_PASSWORD` from your
settings file. `scripts/deploy/make_settings.py` makes that password, also with
`--existing` when one of the two is on. While it is empty, nobody can sign in as
`lake`. That user reads and adds rows, and reads the object storage at
`http://rustfs:9000` and no other address. If your storage has another address,
change it in `docker/clickhouse/local/lake-user.xml`. The export worker below
needs more than `lake` and `default` may do.

For the export, make a ClickHouse user of your own in a file under
`/etc/clickhouse-server/users.d`, with a password, `<access_management>1` and no
`<grants>`. Such a user may do everything, so nothing else should sign in as it,
least of all a connection for searching. Give it to the app with
`CLICKSEC_LAKE_CLICKHOUSE_USER` and `CLICKSEC_LAKE_CLICKHOUSE_PASSWORD`. The API
says when it starts if the export is on and its user may not make users.

The archive ClickHouse provisioning identity needs user/grant management, source
SELECT, cohort table creation and query-log observation. It creates one
deterministic user per export intent. That user creates the cohort, then loses
all permanent table write and DDL rights. It retains SELECT on that specific
cohort and access to S3/temporary table functions for the Parquet export. All
table write/DDL admission checks must fail before `writeClosed` is recorded.
Provisioning credentials are not used to export the cohort. Operators must
restrict external object-store grants and credentials to the deployment's
archive store.

The object store must admit signed S3 requests and return verified `AES256` or
`aws:kms` encryption metadata. RustFS is the supported reference store;
configure a stable SSE-S3 key, bucket default encryption and enabled bucket
versioning. Missing encryption or version authority prevents publication.

Enable small restore with `CLICKSEC_REPLAY_WORKER_ENABLED=true`,
`CLICKSEC_REPLAY_CLICKHOUSE_URL`, its writer user/password and database. The
lake reader settings above are still needed. Small restore does not require
`CLICKSEC_REPLAY_KAFKA_BROKERS`, lake reader enabled, catalog URL or warehouse.
Native restore is additive, calls storage policy immediately before issue and
never expires the archive. A new completed restore may reacquire the exact
horizon lock; live or ambiguous predecessors retain ownership. Existing equal
native points are reconciled before insert, so repeated restore does not add
metric copies.

Managed exports and restores resolve the server's private managed storage
configuration and verify the physical database UUID. Ordinary Source reader or
writer connections cannot authorize cohort DDL or restores. Published archive
reads keep their separate trusted lake reader and remain independent of hot
Source metadata and hot database availability. Explicit unmanaged deployments
continue to use the configured archive/replay execution connection.

Durable-long replay additionally requires lake reader/catalog/warehouse
settings. Product admission resolves a trusted immutable metadata object and
persists that URL with the requested snapshot. Runtime reads that metadata file
and sets the reader's `iceberg_snapshot_id`. A current catalog equality check
followed by a mutable directory read is insufficient. See the maintained
[ClickHouse Iceberg function](https://clickhouse.com/docs/reference/functions/table-functions/iceberg)
for the snapshot and metadata-file settings.

## Independent Parquet readers

Download a manifest-owned object with signed S3 authentication, using the exact
`?versionId=<URL-encoded manifest versionId>` for v2, then verify its SHA256 and
byte length against the immutable manifest, then inspect it with Apache Arrow
independently of ClickHouse:

```python
import hashlib
import pyarrow.parquet as parquet

path = 'part-000.parquet'
assert hashlib.file_digest(open(path, 'rb'), 'sha256').hexdigest() == expected_checksum
table = parquet.read_table(path)
assert table.num_rows == expected_rows
assert set(table.column('archive_version').to_pylist()) == {'clicksec-native-archive.v1'}
assert set(table.column('team_id').to_pylist()) == {expected_team}
assert set(table.column('pipeline_id').to_pylist()) == {expected_pipeline}
# Keep nanosecond timestamps in Arrow; conversion to Python datetime loses precision.
```

An open reader must also enforce authenticated owner, admitted signal/table and
identity version. Reading Parquet proves interoperability; it does not authorize
publication, deletion or a restore to an arbitrary target.

## Disposable runtime verification

`packages/api/jest.archive.config.js` captures the real native fetch before the
generic unit-test webhook mock. The proof uses its own ClickHouse, RustFS with
actual bucket encryption and a Mongo replica set. Each run uses random container
names and ports, removes only those resources and verifies all seven native
families through real export, checked evidence reads and two durable restores.
For each family it replaces the published key with different current bytes and
proves that pinned search, case evidence, Arrow reads and restores still return
the original while leaving the replacement untouched. The registered-team proof
also exercises authenticated product export/list/query/restore routes and
private UUID-bound execution with an unusable legacy connection configured. The
proof also races claims, recovers lost acknowledgements after actual cohort
creation and object upload, and cancels after upload without publishing. It
requires Docker and opt-in `CLICKSEC_ARCHIVE_LIVE=true`; routine unit tests skip
it.

```bash
cd packages/api
CLICKSEC_ARCHIVE_LIVE=true CLICKSEC_ARCHIVE_OPEN_READER_PYTHON=/path/to/pyarrow-venv/bin/python JEST_RETRY_TIMES=0 yarn jest --config jest.archive.config.js --runInBand --coverage=false
```

A single local stack proves the bounded storage protocol. It does not establish
distributed availability or independent trace/metric firehose admission.
Snapshot expiry and destructive compaction stay unavailable until governance
admits fenced execution and verifies retained evidence.
