# Operating a ClickSec evaluation

[Home](../README.md) · [Setup](getting-started.md) ·
[Limitations](known-limitations.md)

These notes apply to the single-node reference stack and the private local
override from getting started. They are not a production operations acceptance.
Use the same Compose files, project, env file, and `clicksec` shell function
throughout. Do not mix the base, development, reference, or proof projects.

After installing a release, follow the
[release walk-through](clicksec/release-walkthrough.md) before calling it
accepted.

## Network and credentials

The setup guide binds UI 8080, API 8000, gateway OTLP 4317/4318, edge HTTP 4319,
syslog 5514, collector diagnostics 13133/24225/8888, ClickHouse native 29000,
and RustFS 29010 to loopback. MongoDB and ClickHouse HTTP have no published host
port. Loopback access is still access by local processes; use an isolated host.
The edge demo receiver is unauthenticated on loopback. ClickHouse and the object
storage ask for the passwords in your settings file. MongoDB has no password:
only containers in the same Docker network can reach it, so do not publish its
port or add other containers to that network.

The reference file defaults ingestion to `127.0.0.1` and rejects wildcard
`CLICKSEC_INGEST_HOST_IP` values, but inherits all-interface application
bindings unless overridden. Remote ingestion requires one exact host address,
firewall rules, appropriate TLS, and a separate review of access boundaries. Do
not expose this evaluation stack to the internet. The reference OpAMP URL is
plain HTTP inside the Docker network. Keep TLS verification enabled when
configuring TLS endpoints.

Keep the generated session secret stable, account passwords unique, and RustFS
credentials private. Enrollment tokens are UID/role-bound bootstrap credentials;
enrolled-agent authentication and OTLP ingestion use the team credential. Do not
rotate that key without planning the collector update and retained-state
transition. Preserve original IDs across restarts. Never paste env files,
cookies, tokens, resolved Compose configuration, backup manifests, or unredacted
telemetry into an issue.

ClickSec does not report usage to anyone. The inherited usage reporters have
been removed, and an old `USAGE_STATS_ENABLED` setting has no effect. Optional
integrations can still contact other services, so review them and your network
destinations before sending sensitive data.

Browsers send no telemetry about ClickSec itself by default. To collect it, set
`NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT` on the app to an OTLP/HTTP address
that your users' browsers can reach, such as `https://otel.example.com`, and
restart the app. The collector there must allow cross-origin requests from the
ClickSec address. `HYPERDX_API_KEY` must also be set. Anyone who can open the
login page can then read that ingestion key, because the browser needs it to
send data. `HDX_EXPORTER_ENABLED=false` keeps browser telemetry off even when an
address is set.

The server sends its own telemetry separately, to `OTEL_EXPORTER_OTLP_ENDPOINT`.
That address is never given to browsers. Keep it set: without it, the telemetry
library sends to hyperdx.io.

## Passwords and keys

ClickSec has no built-in passwords or keys. For a new installation,
`python3 scripts/deploy/make_settings.py` makes them, as the
[setup guide](getting-started.md) describes. Keep the settings file as safe as
the data itself, and keep a copy with your backups.

| Setting                                  | Protects                          | When you change it                                  |
| ---------------------------------------- | --------------------------------- | --------------------------------------------------- |
| `EXPRESS_SESSION_SECRET`                 | Sign-in cookies and signed links  | Everyone signs in again; see below                  |
| `CLICKSEC_CLICKHOUSE_PASSWORD`           | ClickHouse, with all your logs    | The saved connection needs it too; see below        |
| `CLICKSEC_LAKE_CLICKHOUSE_PASSWORD`      | ClickHouse user of the data lake  | Recreate `ch-server` and `app` together             |
| `RUSTFS_ACCESS_KEY`, `RUSTFS_SECRET_KEY` | Object storage                    | Stored files stay readable; change both together    |
| `LAKEKEEPER_PG_PASSWORD`                 | Catalog of the optional data lake | Change it inside the database first; see below      |
| `LAKEKEEPER_PG_ENCRYPTION_KEY`           | Secrets stored in that catalog    | **Never change it.** They could not be read anymore |

The two ClickHouse passwords cannot have `&` or `<` in them: ClickHouse does not
start with those. ClickSec says so when it starts, and the command below does
too.

### An installation from before this version

Older versions had passwords and keys in the source code, where everyone can
read them. Your installation keeps working, but do this **before** you start the
new version, while the old one is still running. Without it, the object storage
stops if its keys are not in your settings file.

```bash
python3 scripts/deploy/make_settings.py --existing YOUR_SETTINGS_FILE --project YOUR_PROJECT
```

It looks at what your installation uses now, tries it, and tells you what is
missing. It changes nothing and shows no values. Run it again with `--write` to
add the missing settings. It keeps the keys in use and never makes up new ones
for storage that holds data. `docker compose ls -a` shows the project name.

Then start the new version as usual. A warning in the log, or from this command,
means that a value is still a public one or is missing. Change those one at a
time, with the steps below and a recent backup. `clicksec` stands for the
Compose command you normally use.

### Change the session secret

Put a new value in `EXPRESS_SESSION_SECRET`; `openssl rand -hex 32` makes one.
Then run `clicksec up -d --no-build app`. After that:

- everyone has to sign in once more;
- enrollment tokens stop working. Collectors that already use the team's
  ingestion key, as the setup guide ends with, are not affected. Issue a new
  token for any other;
- links to silence an alert in messages already sent stop working. They last an
  hour in any case;
- a search inspection that was open has to be run again.

### Give ClickHouse a password

Searches and alerts fail between steps 2 and 3, so do them right after each
other. The collectors keep what they receive and send it afterwards.

1. Add `CLICKSEC_CLICKHOUSE_PASSWORD` to your settings file, with a value from
   `openssl rand -hex 32`.
2. Run
   `clicksec up -d --no-build ch-server app otel-collector otel-collector-edge`.
3. In ClickSec, open **Team settings**, edit the **Local ClickHouse**
   connection, and give it the same password. Do this for every team and every
   saved connection that signs in as `default`.
4. Run a search, and check that new logs arrive.
5. If you make backups with the scripts, give them the same value in
   `CLICKSEC_CLICKHOUSE_PASSWORD`.

To go back, take the setting out, repeat step 2, and empty the password of the
connection.

Older versions also had two ClickHouse users named `api` and `worker`, whose
passwords were their names. They are gone. If something of yours still signs in
with them, let it use a user of its own.

### Change the object storage keys

Put new values in both settings, then run
`clicksec up -d --no-build rustfs app`. If you use the data lake, its catalog
has a copy of these keys: change them there at the same time, or the lake cannot
be read or written.

### Change the password of the lake catalog

Change it inside the database, then put the same value in
`LAKEKEEPER_PG_PASSWORD` and recreate the catalog services. `psql` asks for the
new password, so it does not end up in your command history:

```bash
clicksec --profile firehose exec postgres psql -U postgres -c '\password postgres'
clicksec --profile firehose up -d --no-build postgres lakekeeper-migrate lakekeeper
```

If the warning names `LAKEKEEPER_PG_ENCRYPTION_KEY`, keep that key: there is no
tested way to change it for a catalog that holds data. It is of use only to
somebody who can read the catalog, so change the catalog's password.

## Limits on requests

The API works on a limited number of requests at once. When it has too much to
do, it answers "busy" (status 503) straight away and asks the caller to try
again after a second. The web app repeats most requests by itself and shows a
message if the API stays busy. Health checks (`/health`) are always answered.

| Setting for the `app` container     | Default | What it limits                                                                      |
| ----------------------------------- | ------- | ----------------------------------------------------------------------------------- |
| `CLICKSEC_API_MAX_REQUESTS`         | 1000    | Requests being worked on at once, from everyone together                            |
| `CLICKSEC_API_MAX_UNKNOWN_REQUESTS` | 200     | How many of those may come from callers who are not signed in                       |
| `CLICKSEC_API_MAX_CONNECTIONS`      | 2000    | Open connections to the API port, busy or not, from outside the API's own container |

- Someone with an access key counts as not signed in until the key has been
  checked. After that only the limit for everyone applies.
- If you lower the first setting, the default of the second becomes a fifth of
  it. If you raise it above 1,000, the default of the third becomes twice as
  much. Keep the second below the first, or callers who are not signed in can
  use every place.
- Connections above the ceiling are closed without an answer. The web app in the
  same container has 300 connections of its own on top, so others cannot use
  those up. The port for collectors (OpAMP) is not affected by these settings.
- A caller who is not signed in has 10 seconds to send the content of a request.
  After that the API answers with status 408 and closes the connection. When all
  places for such callers are taken, a new caller gets the place of the one who
  has been sending the longest, and that one gets the 408 sooner. This can also
  happen to a caller with a right access key who is still sending, until the key
  has been checked. A request of up to 4 KB is read completely before that.
- A browser that uses the web app directly asks for about six things at a time.
  Behind a proxy that speaks HTTP/2 it can ask for a whole dashboard at once,
  but the web app passes on at most 256 requests at a time and lets the rest
  wait. Programs that call the API port directly have no such step in between:
  five of them that each ask for 188 charts at once already come close to the
  limit of 1,000. Raise it, or let them ask for fewer at a time.
- Use a whole number above 0. With anything else, such as 0, a negative number
  or text, the API keeps the default and says so in its log when it starts.
- When it refuses requests, the API writes at most one line a minute, with the
  number refused. If you see this in ordinary use, raise the limit and give the
  container more memory.

### Limits on queries

People's queries wait for their turn; alerts and Collectors do not. These
settings of the `app` container start with `CLICKSEC_QUERY_` and count for each
copy of it.

| Setting, default                    | What it limits                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `PLACES_PER_PERSON` 16, `PLACES` 60 | Queries running at once, for one person and for all people together on each ClickHouse. Free places go round the people.     |
| `WAITING` 120, `WAIT_SECONDS` 180   | How many may wait, and how long; then the answer is "busy". Behind HTTP/2, a dashboard with over 130 charts needs more.      |
| `MAX_RUNNING` 80                    | ClickHouse refuses a person's query when it runs this many of any kind. Raise it for a large ClickHouse that others use too. |
| `SECONDS` 300, `MAX_SECONDS` 3600   | Time for a query that names none, unless the team allows more, and the most it can ask for (also for a team that chose 0).   |
| `MAX_MEMORY_GB` 10                  | The most memory a query can ask for. To raise it, also change `docker/clickhouse/local/users.xml`.                           |

## Passwords

**Before you upgrade an existing installation:** releases from before this
change cannot read the new password hashes. If you may want to go back to one,
set `CLICKSEC_KEEP_OLD_PASSWORD_HASHES=true` for the `app` container before the
upgrade. Remove it, and restart the app, once you no longer want to go back.

ClickSec stores passwords as scrypt hashes, with a setting that OWASP
recommends. Nobody has to do anything: a password from an earlier release keeps
working, and its hash is replaced the next time its owner signs in with it.
Sessions, access keys and sign-in through an identity provider are not affected.

- **With the setting on,** passwords are stored in the older, weaker form, which
  every release can read. The API says so in its log at each start; look for
  that line to be sure that the setting has arrived. A hash that is already in
  the new form is turned back when its owner signs in.
- **If you went back without it,** those who signed in or registered on the
  newer release get "Failed to login" on the older one. Nothing is lost, and
  people who are still signed in stay so. To help everyone, start the newer
  release again with the setting on, let them sign in once, and then go back. If
  that is not possible, an administrator who is still signed in can remove a
  member and invite them again. They then get a new account with a new access
  key, so this does not help the only owner of a team. The
  [owner recovery command](clicksec/owner-recovery.md) does not help either: it
  gives somebody the owner role, not a password.
- **Backups** from before the change can be restored as usual. For a backup from
  after it, the same rule applies as for going back.
- Checking a password takes 16 MB of memory and a fraction of a second, on
  purpose. The API works on two at a time and lets 30 more wait. Above that it
  answers "busy" (status 503), and other requests go on as usual. When it does
  so, `passwords` appears in the line about refused calls described above.

### Changing your own password or access key

Everybody can do both under **Team settings, My account**, or from the menu with
their name. Changing the password asks for the present one, and signs the person
out in every other browser. It does not change the access key: after a leak,
make a new one there as well. The old key stops at once. The audit list shows
both, without any value. An administrator cannot set somebody else's password.

If you go back to a release from before this, sessions that a password change
had ended, and that nobody has used since, work there again until they expire.
Change `EXPRESS_SESSION_SECRET` to end all sessions.

### Limits on failed sign-ins

After 10 failed sign-ins for one address within two minutes, further tries are
refused until the two minutes are over, also with the right password. The answer
is the same for an address that nobody has. The count is kept in MongoDB, so a
restart does not clear it.

- **Others cannot lock you out for long.** A browser in which you have signed in
  before has 10 tries of its own, which nobody else can use up. ClickSec keeps a
  cookie there for 90 days. People who are signed in, and access keys, are not
  affected. In a new browser you may have to wait while somebody is guessing.
- **One sender** (an IP address, or a /64 network with IPv6) can fail 100 times
  in two minutes, over all accounts together.
- **Behind a proxy of your own** everybody seems to have the proxy's address and
  shares those 100. Set `CLICKSEC_TRUSTED_PROXIES` for the `app` container to
  the number of proxies in front of ClickSec, usually `1`. Each must add its
  caller to `X-Forwarded-For`, and nobody may be able to reach ClickSec around
  them. Without the setting that header is ignored, because anybody can send it.

## Persistence and retention

| State                                                                               | Reference storage                                        |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Accounts, team/auth configuration, sources, saved searches, dashboards, alert state | `ref_db_data` (MongoDB)                                  |
| Telemetry and ClickHouse storage logs                                               | `ref_ch_data`, `ref_ch_logs`                             |
| Object-store data                                                                   | `ref_rustfs_data`                                        |
| Pipeline key material                                                               | `ref_pipeline_keys`                                      |
| Gateway queue and supervisor identity                                               | `ref_otel_gateway_queues`, `ref_otel_gateway_supervisor` |
| Edge queue and supervisor identity                                                  | `ref_otel_edge_queues`, `ref_otel_edge_supervisor`       |

Docker normally prefixes named volumes with the project name. Inventory actual
mounts, including any inherited or anonymous volumes; this table is not a
complete backup manifest. Optional profiles introduce additional state.
Container restart and recreation preserve mounted volumes. `down --volumes`,
manual deletion, and broad Docker pruning can destroy it. Never remove queue or
supervisor files to repair health: that can discard accepted data or identity.

The seeded telemetry schemas use `HYPERDX_OTEL_EXPORTER_TABLES_TTL`, default
`720h` (30 days). TTL removal occurs through ClickHouse processing, not an exact
wall-clock deletion guarantee. Changing an env value does not rewrite existing
`CREATE TABLE IF NOT EXISTS` tables. Inspect actual table definitions before
changing retention. Hot-retention/archive workflows have separate state and
acceptance requirements; do not assume TTL deletion creates an archive.

The baseline standard collector config has a logical capacity of 1 GiB for each
of the log, trace and metric queues, 64 MiB for the smaller ones, durable file
storage with fsync, unlimited retry elapsed time for transient errors, and
at-least-once delivery. Queue capacity is not a filesystem quota. Compaction is
disabled and files can retain their high-water allocation after drain. Monitor
disk headroom and refusal/retry signals; source producers must retain and retry
refused data. A lost response is ambiguous. These semantics do not automatically
apply to custom edge-forward pipelines or the managed/native/archive lanes.

Source: [reference mounts](../docker-compose.reference.yml),
[standard config](../docker/otel-collector/config.standalone.yaml), and
[seed migration defaults](../packages/otel-collector/cmd/migrate/main.go).

## Check health and troubleshoot

For optional MISP ingestion, firewall blocklist exports and the exact-IP hit
query, see
[Threat intelligence and firewall lists](clicksec/threat-intel-edl.md).

```bash
clicksec ps
```

Check fresh Fleet check-ins and APPLIED status, then submit synthetic logs and
read them back in authenticated Search. Container health alone cannot establish
working ingestion, source authorization, alert delivery, or retained identity.

### Limits for alert rules

Alert rules may read only so much of ClickHouse. If you store many logs or use
rules with long windows, check whether the defaults fit. See
[How much an alert rule may read](clicksec/alert-search-limits.md) for the
`ALERT_SEARCH_MAX_*` settings and how to choose them. After a stop, rules
[work through the time they missed](clicksec/alert-catch-up.md).

### Troubleshooting

| Symptom                          | Check next                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build fails                      | Dependency/image/font network access and available build resources. Preserve the exact error; do not substitute an upstream image and call it ClickSec.    |
| App waits for MongoDB            | `reference-mongo-init` completion and writable-primary readiness. Do not bypass required transactions.                                                     |
| Collector authentication fails   | Token expiry, matching ID and role, and whether the agent already enrolled. Use a new enrollment token for a fresh identity; preserve retained identities. |
| OTLP 401                         | Raw team ingestion key in the authorization header; no `Bearer` prefix.                                                                                    |
| Logs were set aside              | Their times are far from now, for example an import or a wrong clock. See [Logs with a time far from now](clicksec/old-logs.md).                           |
| A field or level looks wrong     | The text of a log can fill in fields, and a level can be a guess. See [Fields and levels from the text](clicksec/log-fields.md).                           |
| No searchable rows               | Fresh APPLIED status, OTLP partial rejection, export failures, selected source and time range.                                                             |
| Recovery 502 or autocomplete 403 | Capture status and a locally reviewed, redacted response body. Previously observed causes are unproven.                                                    |
| Alert checks fail with a limit   | The error on the rule's page, then [the limits for alert rules](clicksec/alert-search-limits.md).                                                          |
| Disk full or queues fail to open | Stop further input where possible, preserve retained files, and resolve storage capacity/permissions without deleting state.                               |

Review service logs locally with care: they can contain telemetry or
credentials. Share only a minimal redacted extract. Stop if identity or
retained-state ownership is uncertain.

## Upgrades and rollback

Record the exact source revision, effective non-secret settings, protected
configuration files, image IDs, and all mounts before changing anything.
Preserve old image layers locally as well as tags; mutable `:local` tags are not
an identity. Build a new candidate from clean, reviewed source in a separate
evaluation environment and inspect migrations before replacing a retained
installation. Keep a complete, protected recovery point first.

Recheck authentication, a saved search, a dashboard, fresh APPLIED receipts,
known event IDs and physical row counts, fresh ingestion, and intended alert
transitions after a change. Going back to an older version of the app or of a
database has not been tested in general. Do not assume switching a tag reverses
migrations. The source
[reference rollout tool](../scripts/clicksec/reference-image-rollout.mjs) has a
narrow reference-service scope; it is not a general production upgrade manager.

## Guarded recovery

**Disaster recovery has not been verified.** A full cold recovery set needs all
volumes, keystore material, protected configuration/credential files, original
source and collector identity, and exact image layers. Store a protected copy
off the host. Checksums detect corruption; an authenticated source is still
needed to trust a recovery set. Never publish its contents.

The source [backup wrapper](../scripts/deploy/clicksec-backup.sh) stops writers
and restarts previously running services. The
[restore wrapper](../scripts/deploy/clicksec-restore.sh) overwrites volumes. Its
`--check` mode validates identity/configuration and archives without stopping
services, but still needs Docker access, locally available helper images, and
readable protected files. It is not a restore rehearsal.

For the setup guide's project, recovery must explicitly set
`CLICKSEC_PROJECT=clicksec-reference` (the tool defaults to `clicksec`),
`CLICKSEC_COMPOSE_FILES` to the absolute paths of **all three** Compose files,
and supply the same environment used to render Compose. Unlike the `clicksec`
function, this tool has no `--env-file` option. Resolve that protected
environment before using it; do not blindly source untrusted text or let the
tracked `.env` change deployment identity. The exact parser and prerequisites
are in [recovery.py](../scripts/deploy/recovery.py) and
[recovery_docker.py](../scripts/deploy/recovery_docker.py).

Do not execute backup or restore merely to follow this documentation. First
review the unresolved archive/hardlink and keystore concerns, verify an isolated
restore and actual readback, and decide the acceptable loss-of-writes window.
The current tool restores existing reference containers; it does not reconstruct
a bare host or save image layers. On partial restore failure, keep services
stopped and preserve the complete set rather than starting a mixture of states.
