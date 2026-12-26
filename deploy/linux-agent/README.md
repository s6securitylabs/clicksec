# ClickSec Linux agent

This bundle sends Linux system logs and host metrics to a ClickSec gateway over
OTLP/HTTP. It has two deliberately separate collection profiles:

- **File-backed (default):** tails common Debian, Ubuntu, RHEL and audit log
  paths with `docker-compose.yml` and `config.yaml`.
- **Journald only (opt-in):** reads exact selected systemd units with
  `docker-compose.journald.yml` and `journald-config.yaml`. It does not tail log
  files.

Both profiles checkpoint their input position and keep the exporter sending
queue in the `clicksec_agent_state` named volume. Preserve that volume during
restart and upgrade. The supported artifact boundary is Docker Engine on Linux
amd64; arm64 and native packages are not admitted. Collector exporter queues
provide at-least-once delivery: a retry or crash can duplicate a record, so
downstream processing must not assume exactly-once semantics.

## Expose one ClickSec gateway interface

The reference deployment keeps OTLP ports on loopback unless an operator selects
an interface address. On the ClickSec server, set this in the protected
deployment `.env`:

```dotenv
# LAN address
CLICKSEC_INGEST_HOST_IP=192.0.2.10
```

For Tailscale, install Tailscale on the ClickSec guest and use that guest's
Tailscale IPv4 address instead:

```dotenv
CLICKSEC_INGEST_HOST_IP=100.64.0.10
```

Recreate only the gateway after checking that the address belongs to the guest:

```bash
ip -brief address
docker compose \
  -f docker-compose.yml \
  -f docker-compose.reference.yml \
  -p clicksec-reference \
  up -d --force-recreate --no-deps otel-collector
```

The setting publishes OTLP gRPC `4317` and OTLP HTTP `4318` on that exact
address. Health and diagnostic ports remain loopback-only. Do not use `0.0.0.0`;
allow TCP 4318 only from the intended LAN subnet or Tailscale peers.

Tailscale encrypts traffic between peers. The current direct LAN endpoint uses
plain HTTP, so use it only on a trusted isolated network or place a TLS reverse
proxy in front of port 4318.

## Choose and install one profile

Copy this directory to the Linux server. In ClickSec, open **Team settings → API
& Agents → Linux ingestion**, select the profile and transport, and copy the
generated protected environment file. It contains the team-wide ingestion key;
save it as `.env` with mode 0600 and never paste it into logs or tickets.

Set `CLICKSEC_OTLP_ENDPOINT` to the matching reachable origin, including the
scheme and port. Set `CLICKSEC_INGESTION_TOKEN` to the raw ingestion key without
a `Bearer ` prefix.

### File-backed default

The unchanged default uses the digest-pinned upstream Collector image. It mounts
host log, identity, proc and sys inputs read-only, uses a read-only root, drops
all capabilities and adds only `DAC_READ_SEARCH` for protected auth/audit files.

```bash
umask 077
cp env.example .env
${EDITOR:-vi} .env
chmod 600 .env
docker compose config --quiet
docker compose pull
docker compose up -d
```

It starts at the end of each matching file to avoid an uncontrolled historical
import. New records from common `*.log`, syslog, auth, secure and Linux audit
paths are sent.

### Journald-only opt-in

The stock minimal Collector image has no `journalctl`, so mounting host journal
files into that image is not a functional profile. The opt-in image instead
copies ClickSec's security-patched OCB binary into a pinned Ubuntu runtime and
installs an exact systemd package from a dated Ubuntu APT snapshot:

- ClickSec OCB distribution `0.167.0`, built by the same hash-locked dependency
  seam as the gateway Collector rather than copied from the upstream prebuilt
  Contrib image;
- Ubuntu 24.04, pinned by Linux amd64 manifest digest;
- Ubuntu snapshot `20260911T000000Z`;
- `systemd=255.4-1ubuntu8.17`, providing `/usr/bin/journalctl`.

The host must have an existing binary journal at `/var/log/journal` (persistent)
or `/run/log/journal` (volatile), plus a readable `/etc/machine-id`. Compose
mounts only the selected journal directory and machine identity read-only; it
will not create a missing host directory. Startup runs `journalctl` against the
mounted directory and fails before the Collector starts if the fixture is not
readable or compatible.

Choose one to eight exact comma-separated units. The UI example
`ssh.service,sshd.service` is intentionally illustrative because distributions
use different SSH unit names; remove units that do not exist on the target.
Globs are rejected. Collection starts at the end of the journal and admits
priority `info` and more severe records, so it does not import history or debug
records by default.

```bash
umask 077
cp env.journald.example .env
${EDITOR:-vi} .env
chmod 600 .env
release_bundle=/path/to/clicksec-release-bundle
expected_release_checksums_sha256=REPLACE_WITH_SHA256_FROM_AUTHENTICATED_RELEASE_RECORD
./start-journald.sh "$release_bundle" "$expected_release_checksums_sha256"
```

Do not add or edit `CLICKSEC_JOURNALD_IMAGE` in `.env`. Team settings generates
only the secret and host-specific settings. Obtain the lowercase SHA-256 for
`SHA256SUMS` from the separately authenticated release record, never
from a file inside the transferred bundle. The placeholder is deliberately
invalid and startup fails until it is replaced.

`start-journald.sh` is one fail-closed Bash transaction. It rejects an image
setting in the operator `.env`, compares the transferred `SHA256SUMS` to that
out-of-band digest, verifies every listed artifact, and only then executes the
checksum-bound `release_bundle.py` shipped inside the bundle. That loader
validates the manifest, release labels, archive and `release.env`, restores the
private/offline image tag, and verifies that tag against the manifest image ID.
The agent workflow does not require a monorepo checkout.
Compose receives that checked non-secret lock directly from the bundle with
`pull_policy: never`; there is no UI repository selector and no operator pull.
The launcher removes any inherited `CLICKSEC_JOURNALD_IMAGE`, reads the
protected operator `.env` first and the checked `release.env` last. Any trust,
checksum, load or Compose validation failure prevents `docker compose up`.

Release producers build the `linux-agent-journald` release-only service from
the shared `journald` target, run the OCB dependency/hash and exact-image
Syft/Grype gates, and bind its single canonical `repository@sha256` identity to
the existing release manifest. The bundle validator rejects schemes,
tag-plus-digest references, non-canonical separators, mutable tags and release
identity mismatches. `images.tar` and the checksum-bound `release.env` preserve
the existing private/offline release workflow by restoring an image-ID-specific
local tag.

The journald container runs as root only to use `DAC_READ_SEARCH`, drops every
other Linux capability, enables `no-new-privileges`, uses a read-only root and a
64 MiB `noexec,nosuid` tmpfs, and bounds its local Docker logs. It does not mount
the host root, systemd sockets or D-Bus and does not request `SYS_PTRACE` or
privileged mode.

The aggregate runtime is not a single-license artifact, so its OCI license
annotation is `NOASSERTION`. The Collector is Apache-2.0. Ubuntu and the systemd
package include their own notices and license terms under
`/usr/share/doc/*/copyright`; systemd contains LGPL-2.1-or-later and other
licensed components. Redistributors must retain and review those package notices
rather than treating the image as Collector-only Apache-2.0 software. The image
also retains ClickSec's license, the Collector license and notice, the exact
Collector transitive-license CSV, and the Go license under `/licenses`; the
runtime proof fails if any of those files or the systemd copyright file is
missing or empty.

## Resource identity and host metrics

Both profiles send stable `host.name`, `os.type`, `service.name` and
`deployment.environment.name` resource attributes. CPU, disk, filesystem, load,
memory, network, paging and process-count metrics are collected every 30
seconds. The journal profile keeps the same identity and metrics mounts as the
file profile; its additional machine-ID mount is read-only.

## Verify and operate

For the file profile:

```bash
docker compose ps
docker compose logs --tail 100
logger "clicksec-linux-agent-test-$(date +%s)"
```

For the journald profile, generate an ordinary event in one selected unit and
then inspect the agent without printing `.env`:

```bash
release_bundle=/path/to/clicksec-release-bundle
env -u CLICKSEC_JOURNALD_IMAGE docker compose --env-file .env \
  --env-file "$release_bundle/release.env" \
  -f docker-compose.journald.yml ps
env -u CLICKSEC_JOURNALD_IMAGE docker compose --env-file .env \
  --env-file "$release_bundle/release.env" \
  -f docker-compose.journald.yml logs --tail 100
journalctl --unit ssh.service --since "5 minutes ago" --no-pager
```

Search ClickSec for the emitted record and confirm host metrics for the
configured `host.name`. A successful start contains `Everything is ready` and
no permission or export errors. During an outage, exporter retry messages are
expected; the persistent queue drains after connectivity returns.

Upgrade the file profile with `docker compose pull && docker compose up -d`.
Upgrade the journald profile by replacing and loading the complete reviewed
bundle, then running the locked Compose `up -d` command. Preserve
`clicksec_agent_state` in either case. Rotating the ClickSec team ingestion key
requires updating every agent `.env` within the server's credential grace
period.

Maintainers can run `deploy/linux-agent/verify-journald-runtime.sh` from a full
repository checkout on a disposable Linux amd64 Docker host. The proof override
builds the shared `journald` target once with `pull_policy: never`; this
maintainer path is not part of the operator bundle. Release verification can set
`CLICKSEC_PROOF_USE_EXISTING_IMAGE=1` to fail closed unless the exact prebuilt
candidate tag exists locally, preventing a proof run from rebuilding or pulling
a substitute. The proof creates uniquely named containers, a network and
volumes, writes real binary journal records with pinned
`systemd-journal-remote`, proves at-least-once queue/cursor behavior across
outage and recreation, and removes only those named proof resources on exit. It
does not read or alter the host journal.
