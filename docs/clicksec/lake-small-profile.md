# Bounded small-deployment archive

The small/default archive is a ClickHouse-dependent export. It is useful for a
bounded open-format backup, read, or restore after data has already reached
ClickHouse. It is not an independent durable firehose and makes no broker,
catalog, connector, or hot-store-outage claim.

The export is a bounded reference-proof command, not an operator API route in
v1. It accepts only an authenticated team, pipeline, fixed log source, time
range, and server ceilings. It first materializes one exact `FINAL` query into a
run-owned ordinary MergeTree table. That immutable cohort—not the live source
range—is the export denominator. Its table UUID, creation-query digest, sorted
event-ID digest, row count, content hash, and write-closed proof are bound into
the manifest.

The export object prefix is derived from hashed team/pipeline/command ownership.
Callers cannot provide SQL, a table, bucket, object prefix, or filesystem path.
Only completed objects with verified byte count, checksum, readback, and
AES256-at-rest evidence can finalize. Foreign-owner, oversized, changed-cohort,
unfinished multipart, corrupt, unreadable, and timestamp-only inputs fail
closed.

Restore preserves deterministic event IDs and reports selected, exported, and
restored counts separately. The lifecycle `restore` operation reads only a
closed manifest record already stored for the owning team and pipeline; v1 has
no API route that publishes such a record, so the reference proof is the only
producer and the API restore path is not claimed as an end-to-end product flow.
Repeating the same manifest uses the same idempotency identity; the reference
proof restores twice into a replacing target and verifies four physical/logical
identities after convergence.

Reproduce the isolated Linux amd64 reference proof with:

```bash
CLICKSEC_LAKE_RUN_ID=p08p04-small bats smoke-tests/reference-deployment/lake-small-profile.bats
```

The harness changes and removes only resources named by the bounded run ID. It
requires at least 8 GiB free and ends only after `cleanupResources=0`.
