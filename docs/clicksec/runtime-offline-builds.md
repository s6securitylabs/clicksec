# Verified offline runtime builds

The systematic remediation started from `f6d970bf`. The migration stage could
not see the host module cache. A fresh local file proxy exposed a second issue:
`go mod download` eagerly requested `go-internal v1.9.0` metadata that the
migration binary does not use. Building `./cmd/migrate` directly with
`-mod=readonly` succeeds with the original pinned Go 1.26 image. Both shipping
Dockerfiles now use that same path. The Sigsum stage retains pinned Go 1.27 and
verifies cached checksum-log records before building its pinned command.

Prepare inputs using `scripts/ci/prepare-offline-go.py` and follow
[docker/offline-go/README.md](../../docker/offline-go/README.md). The
preparation manifest inventories untrusted bytes. Go re-extracts and verifies
module archives inside each actual build stage. Offline builds use a fresh
module and compiler cache, retain the checksum-log public key, disable automatic
Go toolchain acquisition, and have no remote proxy/checksum fallback. Negative
fixtures prove that altered go.mod input is rejected. No scanner threshold, VEX
exception, dependency version, or licence policy changes accompany this.

This provides an input path, not a complete offline distribution. APK archives,
Yarn artifacts, age archive/proof files, all pinned base images, and the entire
OCB dependency closure must also be admitted. A cached layer proves neither
fresh offline completeness nor absence of vulnerabilities.

## Gateway recreation

The reference gateway now persists `/etc/otel/supervisor-data` as well as its
queue directory. A new incarnation cannot safely reopen state owned by the old
incarnation; startup continues to reject that mismatch. For an existing stack,
preserve and transfer its current supervisor data into the new volume **before**
recreating the gateway. Do not regenerate an incarnation or discard queue state
to force startup. This change does not recover identity that was already lost.
Keep the supervisor and queue volumes together for backup, restore and removal.

## Receipt correctness repair

Revision-specific processors now run after lifecycle storage, so recovery uses
the selected revision without placing asynchronous batching before terminal
marking. For supported gateway OTLP log pipelines, the lifecycle record is the
durable obligation and the exporter queue is in-memory with
`wait_for_result: true`; exporter persistent storage is intentionally omitted
because the pinned helper rejects that combination and enqueue is not terminal.

The corrected path was exercised with the pinned real OTLP HTTP exporter and
fsynced file storage through retry exhaustion and abrupt process exit. The
terminal error reached the connector and the raw lifecycle event reopened as
pending. Repeated pending event identities reuse one sequence and durable
record. Buffered file and S3 destinations remain outside the lifecycle mutation
profile rather than gaining bespoke MVP receipt adapters.
