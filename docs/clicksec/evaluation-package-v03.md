# ClickSec 0.3.0-dev.5

This is a private development package for a fresh, small installation with
synthetic data. It includes the API and browser application, plus a Collector
pinned to a separate revision. `manifest.json` records the package revision,
application revision, image IDs and Linux amd64 platform. Their versions differ
because the package reuses unchanged application and Collector bytes.

## Set up a fresh installation

Use Linux amd64, Python 3, Docker Engine and Docker Compose v2 on a trusted local
host. Run as root or user ID 1000, which the protected preview service requires.
Allow space for the included images and new data. The seven services have fixed
limits totaling 2.8 CPUs and 5.5 GiB of memory; leave capacity for Docker and the
host. This sizing is for a small evaluation, not production capacity planning.

Obtain the package from the owner and obtain the SHA-256 digest of its
`SHA256SUMS` file separately. Replace `BUNDLE` with the extracted package
directory, `PIN` with that digest, and `NEW_TARGET` with a path outside `BUNDLE` that does not yet
exist; the installer creates it. Replace the example project name
`clicksec-evaluation` with an unused name starting with `clicksec-`. Images are
included; installation needs no registry pull, build or developer checkout.

```sh
python3 BUNDLE/single_node_install.py verify BUNDLE --checksums-sha256 PIN
python3 BUNDLE/single_node_install.py init BUNDLE NEW_TARGET \
  --checksums-sha256 PIN --project clicksec-evaluation
```

Use the `ports.app` value in the installer's JSON output as `APP_PORT`, then open
`http://127.0.0.1:APP_PORT` and register a fresh account. The supported setup
creates one team. In **Fleet → Credentials and enrollment**, issue separate
gateway and edge tokens, each bound to a different new 32-character lowercase
hexadecimal instance ID. Obtain the new team's ingestion key from **Team
settings**. Replace the placeholders in the JSON below and save it outside `BUNDLE` as
`NEW_PRIVATE_ENROLLMENT.json`, with file mode `0600` so only the file owner has
read/write permission. Use the account that will run the enrollment command.

```json
{
  "teamApiKey": "NEW_TEAM_INGESTION_KEY",
  "gateway": { "instanceUid": "NEW_GATEWAY_32_HEX_ID", "token": "NEW_GATEWAY_TOKEN" },
  "edge": { "instanceUid": "NEW_EDGE_32_HEX_ID", "token": "NEW_EDGE_TOKEN" }
}
```

```sh
python3 BUNDLE/single_node_install.py enroll BUNDLE NEW_TARGET \
  --checksums-sha256 PIN < NEW_PRIVATE_ENROLLMENT.json
```

Wait for both Collectors to report current applied configuration in Fleet.
Save and enable an OTLP log pipeline for the owned edge. Send synthetic records
to the reported edge port, then confirm them in Search. `PIPELINES.md` explains
sample preview; a preview alone does not prove ingestion. Ports bind to the
local machine. The default connection is local HTTP; this package does not
provision the separate test certificate issuer or assert production TLS setup.

## Try the core workflow

Save a search over the test records, create a detection and enable it for a
future complete interval. Wait for its normal scheduled execution. In
**Findings and delivery**, inspect the measured result and evaluated version,
then use **Investigate finding** to create a case or add it to an existing case.
Ordinary and supported ordered-pair correlation findings retain their original
rule, window, entity and count. A notification outcome is separate from a
finding; no configured channel means no delivery proof.

In **Investigations**, edit the summary, attach an event from your team's active
(hot) storage with a note, and read the timeline and structured export. Missing
event data is reported as unavailable; a finding attachment alone does not copy
its underlying records. Archive evidence is refused in this supported mode.
Viewers can read but cannot write. Owners and admins can retrieve a limited set
of audit records in the audit panel; other roles cannot. Audit rows describe the
actor, permission, HTTP action and outcome, not a complete resource-change history.

Disable the test detection when finished. Stop this installation with:

```sh
python3 BUNDLE/single_node_install.py down BUNDLE NEW_TARGET --checksums-sha256 PIN
```

This keeps its data volumes. Keep the private installation files and keys with
their original state. Services do not restart automatically in this evaluation
profile; use the installer's `up` command to start the same installation again.

## What the recovery tool can and cannot do

The package contains `recovery.py`. Use it with the original installation in
place:

```sh
export CLICKSEC_PROJECT=clicksec-YOUR-PROJECT
export CLICKSEC_COMPOSE_FILES=/absolute/path/NEW_TARGET/deployment.compose.json
python3 BUNDLE/recovery.py backup /absolute/path/BACKUPS
python3 BUNDLE/recovery.py restore /absolute/path/BACKUPS/BACKUP --check
```

- `backup` stops ClickSec, copies the settings and all eleven volumes, and
  starts it again. It counts and hashes the contents of both databases with
  programs that their images contain. For this it needs up to 256 MB of memory
  more, for a short-lived container beside the database.
- `restore` puts a backup back into **the same installation**, with the same
  settings and images. `--check` tests whether that is possible and changes
  nothing.
- `restore --new-host` refuses a backup of this package. A new machine cannot be
  built from it.
- The package has no scheduled backup and no command that checks an installation
  after a restore.

## What remains open

This package does not demonstrate full restore, archive operations,
retention/hold controls or aggregate usage features. Archive work item H-2 and
separate syslog work remain on hold. Do not use retained operational data or
upgrade an existing installation with these instructions. Earlier observations
about retries, duplicate delivery and reliability remain limited to their
recorded conditions. This short workflow does not establish reliability over
long runs, crash recovery or exactly-once delivery. The pinned Collector does
not advertise the newer root-rollover capability present in application source.

`LICENSE`, `NOTICE.md` and `dependency-inventory.json` are carried from the
pinned earlier package. The notice retains its old heading. `build-provenance.json`
binds those bytes and identifies unchanged images. The older application
inventory does not fully cover the API and browser application included here.
Selected source is supplied, not a completed source offer or reproducible-build
claim.

Before sharing this package, the owner must resolve these existing open
licensing, notice and source-supply items: matching the application build to its
source and resolving source supply; 22 historical Node/font notice rows;
Sharp/libvips terms and native build/source correspondence; exact
MongoDB 8.0.30 publisher source mapping and related libcurl conditions;
ClickHouse/OS accompanying terms and source; Go utility revisions and build
inputs; and Collector module, copied/generated-code and source-supply material.
Private supplements are not automatically included here. Preparing or testing
this package does not provide legal clearance or permission to publish it or
contact recipients.
