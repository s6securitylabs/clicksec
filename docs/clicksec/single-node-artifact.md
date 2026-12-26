# Local ClickSec 0.1.0-rc.1 single-node artifact

This artifact installs the app/API, MongoDB replica-set initializer, ClickHouse,
packaged gateway and packaged edge. It needs Linux amd64, Python 3, Docker
Engine and Docker Compose v2. It needs no developer checkout, Node installation,
registry pull, private configuration or real telemetry. The app and
diagnostic/ingestion ports bind only to loopback. No fleet administration, cost,
correlation, preview, archive storage, journald agent or firehose service is
part of this profile. Basic collector enrollment remains supported. Runtime
route isolation must be verified separately on the exact candidate; service
exclusion alone is not proof.

This profile assumes a trusted local host. The loopback edge receiver accepts
telemetry from local producers and forwards it with the enrolled collector's
identity. The gateway OTLP receiver requires the generated ingestion key.
Browser sessions and query credentials are separate from that key. Loopback
binding does not isolate telemetry from other processes on the same host.

The artifact contains exact image IDs, linux/amd64 identity and OCI release
labels, image bytes, frozen source, build provenance, dependency metadata,
license/credit, explicit public configuration assets and SHA256SUMS. Dependency
inventory reads actual OS and Node package metadata, license texts and Go binary
build metadata through allowlisted paths in stopped, network-disabled image
containers. The exact temporary containers are removed afterward. This inventory
records shipped dependencies; it does not establish vulnerability disposition or
license completeness for unknown upstream packaging conventions. Inherited
HyperDX 2.0.0 workspace metadata is a build contract. ClickSec release metadata
is 0.1.0-rc.1. Transfer the SHA256SUMS SHA-256 digest separately from the
bundle. The installer requires that external pin and checks every listed file
and the exact file set before invoking the checked loader. Treat the separately
pinned installer as executable code; do not trust a pin obtained only from the
bundle.

From the frozen committed candidate after build-release-candidate.mjs succeeds:

```sh
node scripts/clicksec/single-node-artifact.mjs CANDIDATE NEW_BUNDLE BUILD_EVIDENCE \
  APP_IMAGE_ID COLLECTOR_IMAGE_ID CLICKHOUSE_IMAGE_ID MONGO_IMAGE_ID
```

Use the normal artifact's installer on an isolated clean target:

```sh
python3 BUNDLE/single_node_install.py verify BUNDLE --checksums-sha256 PIN
python3 BUNDLE/single_node_install.py init BUNDLE NEW_TARGET \
  --checksums-sha256 PIN --project clicksec-unique-local
```

`init` emits a public receipt with allocated ports, project and release
identity. It refuses an existing target or project resources, loads checked
images and starts db, initializer, ClickHouse and app. `--ports-json` optionally
supplies a JSON object of integer loopback ports named api, app, ingest, grpc,
health, metrics, fluent, edge, syslog and ch. Omitted ports are selected
dynamically. Dynamic port reservation ends immediately before Compose publishes
the ports; concurrent host activity can cause an honest failed install, which
must be kept. The explicit proof option `--external-scheduler` turns off the
background alert scheduler so the synthetic journey can evaluate its owned
alerts deterministically. The normal installation runs its scheduler.

Register a synthetic user using the receipt's API URL. Obtain the generated team
API key and separate enrollment tokens from `/team/enrollment-tokens` for random
32-character lowercase hexadecimal gateway and edge instance identities. Supply
these generated values through stdin, never arguments or logs:

```sh
python3 BUNDLE/single_node_install.py enroll BUNDLE TARGET --checksums-sha256 PIN
```

The stdin JSON has `teamApiKey`, `gateway: {instanceUid, token}` and
`edge: {instanceUid, token}`. This starts the app and both packaged collectors.
An optional `webhookHostnameAllowlist` may name `localhost` or a literal IP for
the owned synthetic receiver; it supplies no credentials and is never inferred
from external configuration. After enrollment, the same command can rotate the
agents to their generated team key while retaining instance UIDs. The 0700
target contains private 0600 Compose configuration with generated
session/enrollment values. Do not read, copy or log that private file as release
evidence. The receipt contains no credentials.

Retry `enroll` with the original gateway and edge IDs if startup fails. The
installer preserves IDs as soon as they are staged in the private Compose file,
even if an interrupted attempt has not updated `installation.json`. It refuses
replacement IDs and an ID shared by both roles before writing configuration or
starting services. Same-ID credential updates remain supported. If a bootstrap
token was already used, supply the supported enrolled-agent credential for that
same identity; do not erase supervisor or queue state to enroll again. Input
refusals give fixed guidance without printing credentials.

The receipt's `enrolled` field records local configuration intent. It does not
confirm server authentication, applied configuration or delivery. Check fresh
Fleet check-ins and APPLIED receipts for both original IDs, then verify a
synthetic record in Search.

`up` and `down` use the same bundle, target and checksum arguments. `down`
removes project containers/network and retains volumes and image bytes; it never
requests volume deletion. Dedicated named volumes retain MongoDB, ClickHouse
data/logs, the complete app keystore, gateway/edge queues and supervisor state.
State is independent of the artifact directory and all bind mounts are confined
to the shipped public assets. The four public bind files have mode 0644 so the
packaged container users can read them; generated session/enrollment
configuration remains private in the target. Compose pins image IDs and disables
builds and pulls. No Docker socket or host state directory is mounted into the
deployment.

Measure actual install memory/CPU/disk observations and report host requirements
from that evidence. A 64 MiB collector queue is not a complete memory cap; the
processor memory limit of 1500 MiB and spike limit of 512 MiB are separate
inputs. Docker Memory 0 means no container memory limit. This bounded synthetic
local install does not establish scale, throughput or production readiness.

Retention/hold-protection, managed archive, full native backup/restore and
recipient keystore recovery remain OPEN and held. No TTL/retention mutation,
partial backup, mock restore, pilot, public registry upload, push, tag or
publication is authorized by this installation slice. Persistent volumes and
restart readback establish no complete disaster-recovery claim. Milestones 2–3
and full milestone 4 acceptance remain unresolved; the RC remains INCOMPLETE.
