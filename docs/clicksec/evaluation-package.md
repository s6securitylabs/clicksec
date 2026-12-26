# Install ClickSec 0.2 for an isolated trial

This development package is `ClickSec-0.2.0-dev.3-linux-amd64`. It includes the
application, MongoDB for settings, ClickHouse for searchable logs, edge and
gateway Collectors that receive and forward logs, and a separate service for
real Collector sample preview.
The Docker images are included. Installation needs Python 3, Docker Engine and
Docker Compose v2, with no registry download, Node installation or checkout.

These notes accompany the sealed package. Keep them beside it; do not replace
files inside the package or regenerate its checksums for a documentation update.

| Package identity | Value |
| --- | --- |
| Version | `0.2.0-dev.3`, Linux amd64 |
| Application source | `618dd5cbcb8c536033585885461a8ab0643e4ea3` |
| SHA256 fingerprint of `SHA256SUMS` | `88e3f6c94d4cd6210d0b30115d8d15bdc71ffc6d52688a07d081c00a8a3d1157` |
| Image identities | Exact service-to-image mapping in `manifest.json` |

The owner must supply the fingerprint through a trusted channel. This table
identifies the tested package; it does not establish permission to share it.

Use a fresh Linux amd64 host or an isolated test environment. This is not a
production release. Use synthetic logs. The supported live path is one
OpenTelemetry Protocol (OTLP) log input on an edge Collector, processing through
the saved pipeline, then the managed gateway and the team's ClickHouse storage.
Other source types, external destinations and gateway pipeline authoring are
unavailable for live collection in this build. A disabled draft can still be
used for sample preview.

## Install and sign in

Run as root or as the Linux user whose numeric ID is 1000 (`id -u` shows it).
The preview service uses that ID to read its protected authentication file.
Ports listen on the local machine only. This assumes a trusted local host;
other local processes can reach those ports.

Obtain the package and its SHA256SUMS fingerprint separately from the owner.
A fingerprint inside the same package is not an independent check. Do not reuse
an existing deployment directory, production data or credentials.

Replace `BUNDLE`, `PIN` and `NEW_TARGET` with the package directory, separately
supplied fingerprint and a new private installation folder. Choose a unique
project name beginning with `clicksec-`.

```sh
python3 BUNDLE/single_node_install.py verify BUNDLE --checksums-sha256 PIN
python3 BUNDLE/single_node_install.py init BUNDLE NEW_TARGET \
  --checksums-sha256 PIN --project clicksec-trial
```

The installer checks the package, loads its pinned images, creates new storage
and generates installation credentials. It starts MongoDB, its initializer,
ClickHouse, the app and preview service. The receipt reports the allocated ports.
Open `http://127.0.0.1:APP_PORT` with its app port and register a new test account.
Registration creates the first team only.

The first startup does not start the two Collectors. They start after enrollment.
Keep the default scheduler setting: it runs alert checks automatically. Do not
use `--external-scheduler` for this walkthrough.

## Configure collection

Open **Pipelines** and create a pipeline. Its default edge input accepts OTLP
logs and forwards to this installation's managed gateway. Keep it disabled while
you edit its processing, save and reload it, and follow **PIPELINES.md** to try
sample records. Preview tests processing; it does not verify input connections,
agent deployment or delivery to storage.

Live collection also needs the packaged edge and gateway enrolled using separate
identities for their two roles. In **Fleet → Credentials and enrollment**, issue
one token for **Gateway** and one for **Edge**, each bound to a different new
32-character hexadecimal instance ID. Obtain the ingestion key from **Team
settings** in this new installation. An enrollment token connects one Collector;
the ingestion key authorizes incoming logs. Keep each role, ID and token matched.

Create a private JSON file, readable only by its owner, using this structure.
Replace every placeholder with the values from this new installation. Do not use
credentials from the retained test installation or another deployment.

```json
{
  "teamApiKey": "NEW_TEAM_INGESTION_KEY",
  "gateway": {
    "instanceUid": "NEW_GATEWAY_32_HEX_ID",
    "token": "NEW_GATEWAY_ENROLLMENT_TOKEN"
  },
  "edge": {
    "instanceUid": "NEW_EDGE_32_HEX_ID",
    "token": "NEW_EDGE_ENROLLMENT_TOKEN"
  }
}
```

Pass that file through standard input. The command contains its path, not the
credential values. Keep the file and installation directory private; do not put
their contents in shell history, reports or the package.

```sh
chmod 600 OWN_ENROLLMENT.json
python3 BUNDLE/single_node_install.py enroll BUNDLE NEW_TARGET \
  --checksums-sha256 PIN < OWN_ENROLLMENT.json
```

After enrollment, keep the same instance IDs and all stored Collector state.
If startup fails, retry `enroll` using those IDs. The installer refuses changed
or shared gateway/edge IDs before writing settings or starting services, even
when an interrupted attempt staged the IDs before updating installation state.
Same-ID credential updates remain supported; after a bootstrap token has been
used, supply the supported enrolled-agent credential for that identity. Preserve
supervisor and queue volumes. Input refusals explain what to fix without
printing credentials.

The installer's `enrolled` field records staged local settings. Confirm fresh
Fleet check-ins and APPLIED receipts for both IDs to establish actual server
authentication and applied configuration.

Enable the saved pipeline and save again. Matching edge Collectors receive the
configuration through the existing control connection. Confirm the actual agent
reports the new applied configuration before sending logs. Send OTLP/HTTP logs
to `http://127.0.0.1:EDGE_PORT/v1/logs`, using the receipt's edge port and the
installation's ingestion key. This is the managed input that runs saved
processing. Search the team's log source to check delivered records.

Only one enabled OTLP log pipeline is allowed per team. Edit that pipeline rather
than enabling a competing input. Disabling an active pipeline or changing a
destination with queued records can require a drain: waiting for the Collector to
finish sending those records. Do not bypass the resulting error by deleting queue
state. Missing or failed previews, agent application and delivery remain
errors, not successful empty results. Records can be delivered more than once;
inspect physical duplicates when checking totals.

## Search and inspect results

In **Search**, select this team's log source, choose a recent time range and run
a query for your synthetic record. Save the search, leave the page, then reopen
it from **Saved Searches** and run it again. Turn on **Live Tail** before sending
more records to see new arrivals without repeatedly pressing Run.

In **Dashboards**, create a dashboard and add a search tile using the same source
and query. Save it, leave the page and return to check its settings and results.
For a detection, use the saved search, test complete UTC-minute time ranges,
then enable the saved rule. A successful preview does not send a notification.
Delivery needs a configured destination and a successful scheduled execution.

This exact package passed a fresh isolated installation, saved pipeline editing
and real Collector preview, applied edge collection, and searchable retained
records. Focused checks also covered access refusals, preview failure/recovery,
same-identity Collector restart and short interrupted persistent-queue delivery.
Saved-search rerun, Live Tail with twelve new records, dashboard reload and a
scheduled HTTP alert with nineteen matching records passed on the same package.
That alert reached a separate local test receiver; the receiver is not included
in the package, and external notification delivery was not tested.

## Keep the original state together

Keep `NEW_TARGET` private. Its original configuration, installation identity and
preview authentication file are needed for restart and recovery. Keep all eleven
named volumes, including the full key store and both Collectors' durable queues
and identities. Do not replace keys, regenerate identity or merge another
installation's state to make a check pass.

```sh
python3 BUNDLE/single_node_install.py down BUNDLE NEW_TARGET --checksums-sha256 PIN
python3 BUNDLE/single_node_install.py up BUNDLE NEW_TARGET --checksums-sha256 PIN
```

`down` keeps the volumes. The recovery tools require the complete original
configuration, exact images and all state volumes. A successful installation,
preview or restart is not proof of complete cold recovery; that needs a separate
restore check on the exact package. Do not use an unverified backup as the only
copy of important data. Complete original-state restore remains unaccepted.
Preserve the original users, teams, saved analyst documents, database/table
identities and old records as well as the files and volumes. Recovery acceptance
also needs restored authentication, queued delivery, fresh ingestion and a real
automatic alert, with the recovery point and any loss reported. The existing
archive and syslog restrictions remain in force; no substitute recovery path is
accepted. Tenant separation, protected query credentials, read-only queries,
retention and hold checks remain required.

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

## Limits and sharing

This build reuses pinned dependency, database and Collector image bytes, with the
current compiled API and rebuilt interface in a new application image. The build
record names the exact inputs. It does not claim reproducible binaries, a fresh
dependency audit or complete licence/source-offer clearance. The selected source
archive omits original history and excluded configuration/tooling. It does not
contain all source needed to build the package or establish that obligations to
supply source code have been met. Existing findings and owner/legal decisions
remain open.

The included dependency inventory and notices were retained from the frozen
v0.1 inputs. The inventory still identifies the earlier app image; it is not a
complete list verified against the rebuilt dev.3 application. Image labels or
downloaded source alone do not settle which terms apply or meet source-supply
requirements. The owner keeps the outstanding component-specific sharing
requirements separate from the technical results.

This trial establishes no production, throughput, scale or complete-release claim.
The owner decides whether and how to share the exact package. Installation does
not authorize production changes, publication or contact with a prospective tester.
