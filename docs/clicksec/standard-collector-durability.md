# Standard packaged collector durability

The ordinary ClickSec gateway uses the packaged Collector's supervisor entrypoint and the API's OpAMP-generated baseline. Standalone mode projects the same baseline into committed generated YAML. Neither path requires a custom persistent-queue overlay.

## Admission and storage contract

For the standard, unmanaged ClickHouse baseline (`writer == null`):

- Both `clickhouse` and `clickhouse/rrweb` use `file_storage/standard`, with `fsync: true`, private directory permissions, and `recreate: false`.
- Standard bootstrap pipelines retain synchronous memory limiting and log transformation, but no longer acknowledge through an asynchronous in-memory `batch` processor. ClickHouse-friendly batching happens **after persistent exporter-queue admission**.
- Transient export retries have no elapsed-time expiry (`max_elapsed_time: 0s`). This does not turn permanent export failures into retryable failures.
- The exporter explicitly sets `wait_for_async_insert=1`, so an asynchronous ClickHouse insert must finish its server-side flush before the queue obligation is completed. This is not a replication/quorum or underlying-device power-loss guarantee.
- Authentication remains before ingress admission. Missing or invalid ingest credentials are not accepted into the queue. Authentication overlays activate both authentication and queue storage.
- Queue overflow is nonblocking: admission fails rather than acknowledging an unbuffered request. Producers must retain and retry refused data; a lost response is ambiguous and must not be counted as a confirmed refusal.

The packaged, version/hash-gated exporterhelper patch restores dispatched requests in one file-storage transaction: it does not delete the old durable copy before committing the replacement. Admission, dispatch and completion publish their metadata only after the corresponding transaction succeeds. Dispatch storage failures retain the obligation and retry; failed completion retains the record and capacity until restart/replay rather than falsely acknowledging its deletion. These transactions rely on the packaged file-storage implementation's bbolt atomicity. Missing or corrupt queue obligations fail closed.

When JSON export is enabled, standard logs/traces validate their serialized attribute maps before durable admission. Unsupported JSON values receive a sanitized permanent refusal rather than occupying an indefinitely retrying queue worker.

Storage is below `/var/lib/clicksec/queues/${CLICKSEC_AGENT_ROLE:-gateway}/baseline`. The normal gateway and reference deployment already mount the role's persistent queue volume. Keep that volume through container recreation; removing it, including `docker compose down --volumes`, intentionally destroys retained data.

The edge's own forwarding queue is described [below](#the-edge). The opt-in managed writer, other custom forwarding pipelines, Linux host bundle, auxiliary PromQL export, and the lifecycle connector are separate lanes. This change must not be interpreted as new acceptance for them.

## Shared packaged supervisor console logging

The normal packaged supervisor serializer fixes `telemetry.logs.output_paths` to `[stderr]` for **all roles**, including default, edge and gateway. Collector child output still follows the ordinary `agent.log` FIFO/tailer path to stdout; supervisor records use stderr. This separates two independent processes that otherwise write the same stdout and can interrupt a Collector JSON record. It does not enable `passthrough_logs`, wrap or reconstruct Collector records, raise the supervisor's default info level, add an environment override, or change authentication, TLS, identity, capabilities, queue/retry/batch defaults or crypto contracts. This shared logging change is not acceptance of the separate managed lane.

The serializer's standard-library tests check the fixed output routing and existing literal-value/refusal behavior. The supervisor image-build stage also requires an offline check against its exact pinned, held-patched `config.Load` and `telemetry.NewLogger`: the previous projection and new projection must decode identically except for supervisor stdout-to-stderr routing, and a harmless info sentinel must appear only in stderr while debug remains disabled. The standard-library-only serializer stage explicitly skips that integration when the supervisor module is absent; the actual supervisor build gate cannot skip it. No supervisor, Collector or network fixture is started by this check.

Separating the identified writers does not prove every possible buffering or record-framing mechanism, uninterrupted retry-loop age, or retention/replay by itself. A malformed post-300-second logs prefix in retained stdout is not a complete retry-decision record; framing corruption need not be the only reason such evidence is absent. Source-bound image validation and the unchanged strict runtime proof remain necessary.

## Capacity and operational limits

`CLICKSEC_STANDARD_QUEUE_CAPACITY_BYTES` controls the standard queue capacity; the default is **1,073,741,824 bytes (1 GiB)** for each of logs, traces and metrics. The queues for session logs and for [logs with a time far from now](old-logs.md) hold 64 MiB each and have no setting. The packaged byte-queue patch measures the complete serialized durable request, including persisted transport metadata and span context, not only its telemetry protobuf. The standard topology has separate main logs, traces, metrics, and session-log queues. Pending and in-flight obligations remain reserved until durable completion. A lowered capacity does not erase an existing backlog; new admissions are refused until it drains sufficiently.

**How long the queue lasts.** Measured, a log takes 140 bytes in the queue if it is one short line, 640 with 300 characters and 6 fields, and 2,300 with 1,000 characters and 25 fields. At about 1,000 bytes a log, 1 GiB holds one million logs. That is more than an hour and a half at 600,000 logs an hour. If your busiest hour has two million, set 2 GiB. After that the collector answers 503.

**How much disk to keep free.** With the defaults, the gateway's queues can hold 3.1 GiB, the edge's 1.3 GiB, and the table for old logs 2 GiB. In the test a queue's file was 1.6 times as large as its contents, so allow about 9 GiB for all of it.

Database pages, free-page high-water allocation and transaction overhead require additional physical disk headroom. A logical queue capacity is **not a hard filesystem quota**. Automatic compaction is disabled: the pinned storage extension has a rebound-compaction shutdown/reload deadlock. Queue files can retain their allocated high-water size after draining. No disk-alert, hardware or production infrastructure is installed by this change.

The existing batch-size variables tune the standard exporter's queue-level batching: `HYPERDX_OTEL_BATCH_SEND_BATCH_SIZE` (default 10,000 items) and `HYPERDX_OTEL_BATCH_SEND_BATCH_MAX_SIZE` (default 0, no additional item-count maximum). The byte-bounded queue still limits the outstanding data. `CLICKSEC_STANDARD_BATCH_FLUSH_TIMEOUT` controls its positive flush interval (default 5 seconds). The older `HYPERDX_OTEL_BATCH_TIMEOUT`, including its supported `0s` value, continues to configure the distinct custom processor batch; it is not reused as an invalid zero queue-flush interval. Item-sized batching avoids the upstream byte-batching behavior that can discard an admitted single oversized record. Custom processor configurations can still replace bootstrap processor lists, but introducing a pre-queue asynchronous processor forfeits durable-before-ACK semantics.

The packaged migration step runs before supervisor startup. With storage unavailable, a recreated collector may be unable to ingest until migration startup succeeds. This is exposed unavailability, not permission to fall back to volatile buffering. Unwritable/corrupt queue storage must likewise fail visibly; do not delete retained queue files to make a collector appear healthy.

Delivery is **at least once**, not exactly once. A crash after storage commit but before queue completion, or a producer retry after a lost acknowledgment, can replay data. A deduplicated total is not evidence that no duplicate delivery occurred. Permanent backend refusal, deliberately deleted volumes, unrecoverable corruption, failed devices, and unsupported custom processors are outside the transient-outage retention guarantee.

## The edge

The edge forwards logs from port 4319 to the gateway (`docker/otel-collector/edge.config.yaml`). It answers "accepted" only after it has written the request to its own disk queue. It passes each request on as it came, because the gateway takes at most 20 MiB at once and makes the large batches itself.

`CLICKSEC_EDGE_FORWARD_QUEUE_CAPACITY_BYTES` sets the size, 1 GiB by default. When the queue is full, the edge answers 503 and stores nothing more until there is room.

**Do not restart the edge while ClickHouse is down.** At every start it first sets up tables in ClickHouse, and it stops if it cannot. Docker keeps starting it until ClickHouse is back. Until then the edge takes no logs. Those it already has stay on its disk and are sent afterwards. The same is true of the gateway.

**Who sends again after a 503.** OTLP agents and collectors do, for as long as they are set to. A program that ignores the answer loses that log. Syslog over UDP gets no answer at all, so logs sent that way are lost while a queue is full or a collector is down.

**What the gateway may answer.** After 429, 502, 503 or 504, or no answer, the edge keeps the logs and tries again without end. **After any other error, such as 400, 401, 403, 404, 413 or 500, it drops them.** A wrong or replaced ingestion key gives 401, so change the key on the edge at the same time as on the gateway. The Collector has no setting for this; keeping such logs would need a change to its OTLP exporter. You see it in two places:

- the edge's log says "Exporting failed. Dropping data" with the answer it got;
- the counter `otelcol_exporter_send_failed_log_records` with `exporter="otlphttp/gateway"` goes up on the edge's port 8888.

## Reproducible developer proof

`scripts/clicksec/standard-collector-durability-proof.mjs` uses uniquely owned disposable storage, persistent queue/supervisor volumes, the source-bound packaged supervisor image, the compiled API's actual OpAMP endpoint, normal registration/Connection/Source creation, and authenticated product search. It does not import or execute the older custom-overlay proof.

The runner requires an explicit isolated-fixture opt-in, a frozen candidate manifest and workspace-resolution guard, an API build-artifact record, and an immutable Collector image with a matching package-source label. Fresh enrollment uses the product's UID/role-bound, expiring enrollment token and supported `OPAMP_AGENT_INSTANCE_ID` setting; the actual supervisor UID and recorded token use must match before testing ingestion. Bootstrap enrollment and ingestion credentials remain distinct. Retained-identity recreations use the already-enrolled authentication path. It rejects accidental repository `.env` access and retains raw transport/readback evidence. Default-capacity verification and a separately identified supported reduced-capacity overflow scenario must not be conflated.

Each successful recreation must satisfy one bounded readiness conjunction: the newly created owned container's exact ID and start time, that container's actual supervisor startup UID and live child health, and a fresh authenticated APPLIED/hash/health receipt. The public `health.reportedAt` and `lastSeen` values must be after that incarnation starts; a recent cached healthy record is insufficient. These timestamp and local runtime checks do not assert cryptographic process-generation or native physical-lifecycle acceptance. Product search uses its supported result limit with strict truncation detection, fails fast on terminal validation errors, and respects rate-limit pacing rather than disabling product controls.

The default proof keeps the storage outage for at least 330 seconds, measured monotonically, and separately requires a complete structured logs-signal ClickHouse export-failure/retry-decision record timestamped more than 300 seconds after the first confirmed outage acknowledgment. This is outage-relative retry-failure telemetry, not evidence of an uninterrupted per-request retry-loop age or the exact start of the next attempt; the unlimited retry configuration is verified separately. Logger-time comparisons require a stable local fixture clock. Missing, malformed, interleaved or unrelated-signal records fail the proof rather than being reconstructed. Retaining Docker stdout and stderr separately does not repair fragments already interleaved within one stream.

The disposable Mongo fixture uses a transaction-ready single-node replica set, matching the normal API's requirement. Readiness includes a real transaction rollback probe before API startup. Every data destination declared by the pinned support images is explicitly mounted from a uniquely labeled owned volume; mount names and ownership are retained before readiness and cleanup. Container removal alone is not evidence that anonymous volumes have been removed. Unattributed resources must not be pruned.

Example inputs after creating and compiling the frozen candidate and building its image:

```sh
CLICKSEC_STANDARD_DURABILITY_ISOLATED=1 \
CLICKSEC_STANDARD_CANDIDATE_ROOT=/tmp/clicksec-standard-candidate-c878bdeb \
CLICKSEC_STANDARD_API_ARTIFACTS=/tmp/clicksec-standard-durability-c878bdeb/api-artifacts.json \
CLICKSEC_STANDARD_COLLECTOR_IMAGE=sha256:<source-bound-image-digest> \
node /tmp/clicksec-standard-candidate-c878bdeb/scripts/clicksec/standard-collector-durability-proof.mjs
```

Run the separate overflow fixture with `CLICKSEC_STANDARD_SCENARIO=overflow`. Evidence must reconcile confirmed accepted, confirmed refused, retried and ambiguous producer attempts against full original bodies, nanosecond timestamps and raw physical duplicate rows, rather than reporting only unique-ID totals.
