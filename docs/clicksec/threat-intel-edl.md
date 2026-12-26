# MISP intelligence and firewall lists

ClickSec can pull IDS attributes from one operator-configured MISP instance and
serve active indicators as firewall lists or CSV. There is no UI. Intelligence
is shared across the installation. Any valid user API key with read access can
read it. The dedicated EDL token only grants the five GET exports below; it
grants no ingestion or other API access.

The feature creates `default.threat_indicators` through its own ClickHouse
client before ingestion and before an authenticated export query. Each client
lifecycle uses an idempotent `CREATE TABLE IF NOT EXISTS`, compatible with the
collector's existing seed. This also works on a fresh single-node installation:
that profile deliberately skips collector seeds. Intelligence bootstrap does not
require telemetry tables and does not change managed per-team table inventories,
provisioning or collector startup.

Set a MISP URL or an EDL token to enable intelligence storage. When both are
unset, no intelligence client, table bootstrap, reads or writes run. Ingestion
still skips whenever the MISP URL is unset, including on export-only installs.
An otherwise authenticated export returns 503 while storage is disabled.

The API and task must reach the same ClickHouse server using the server-owned
`CLICKHOUSE_HOST`, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` settings. Grant
the account CREATE TABLE on `default.threat_indicators`, SELECT for exports and
INSERT for ingestion. Ingestion needs the same three rights on
`default.threat_intel_ingest_cursors` and, when snapshot feeds are named, on
`default.threat_intel_listings`, `default.threat_intel_import_runs` and
`default.threat_intel_feed_passes`, plus OPTIMIZE on
`default.threat_indicators`. No client-supplied connection is used. Bootstrap
does not ALTER or repair an incompatible existing table. If bootstrap fails, the
task stops before contacting MISP and an export returns 503; the owned client
closes and the next execution retries.

## Settings

Pass these variables to both the API and the ingestion task as applicable. Mount
secret files outside the repository. A direct secret and its `_FILE` alternative
cannot be set together. File contents are read and trimmed at process startup;
restart the process after rotating a file.

| Variable                                                        | Default  | Purpose                                                                                                     |
| --------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| `THREAT_INTEL_MISP_URL`                                         | unset    | MISP base URL, including a base path if needed; unset makes ingestion an info-logged no-op                  |
| `THREAT_INTEL_MISP_API_KEY` or `THREAT_INTEL_MISP_API_KEY_FILE` | unset    | MISP key with attribute read access                                                                         |
| `THREAT_INTEL_MISP_VERIFY_TLS`                                  | `true`   | Verify the MISP server certificate; keep enabled outside isolated development                               |
| `THREAT_INTEL_MISP_CA_FILE`                                     | unset    | Optional PEM CA bundle for MISP HTTPS                                                                       |
| `THREAT_INTEL_MISP_WINDOW`                                      | `30d`    | MISP `last` search window                                                                                   |
| `THREAT_INTEL_INGEST_INTERVAL`                                  | `1h`     | In-app polling interval and external scheduling guidance; accepts durations such as `15m`                   |
| `THREAT_INTEL_MAX_INDICATORS`                                   | `100000` | Per-run examined-attribute cap and per-export candidate cap                                                 |
| `THREAT_INTEL_PAGE_SIZE`                                        | `1000`   | Fixed MISP page size, at most 100000                                                                        |
| `THREAT_INTEL_RETENTION_DAYS`                                   | `30`     | Indicator expiry after its last-seen timestamp                                                              |
| `THREAT_INTEL_SNAPSHOT_EVENTS`                                  | empty    | Comma-separated MISP event IDs of feeds that are a full current list; see [Snapshot feeds](#snapshot-feeds) |
| `THREAT_INTEL_SOURCE_NAME`                                      | `misp`   | Source label written to indicators                                                                          |
| `THREAT_INTEL_REQUEST_TIMEOUT_MS`                               | `30000`  | Deadline per MISP request, including body; at most 300000                                                   |
| `THREAT_INTEL_EDL_TOKEN` or `THREAT_INTEL_EDL_TOKEN_FILE`       | unset    | Dedicated read-only export token                                                                            |
| `THREAT_INTEL_ALLOWLIST`                                        | empty    | Comma-separated IPs, CIDRs and domains that must never be exported                                          |

Invalid settings fail with a generic error rather than including their values.
MISP responses and transport errors are never logged or included in thrown
errors. API request logs redact Authorization and scalar, array, indexed and
object forms of `token` query parameters, including encoded or malformed keys on
rejected requests. Structured key contents are discarded too. Export requests
redact those credentials from HTTP tracing before body parsing or CORS can
reject a request. The inline serverless entrypoint scrubs the incoming span
before database initialization, including on a database-failure 503. Scrubbing
changes telemetry, leaving authentication URLs and headers intact. MISP requests
suppress HTTP tracing, including optional advanced network capture. Configure
any reverse proxy or firewall management logs to redact query tokens too. Prefer
HTTPS for API/firewall and MISP traffic.

## Run ingestion

The task uses the same entrypoint as `check-alerts`. In a built API environment,
run this from `packages/api` with its normal environment and ClickHouse
settings:

```sh
RUN_SCHEDULED_TASKS_EXTERNALLY=true node build/tasks/index.js ingest-threat-intel
```

For example, an hourly cron entry can call an operator wrapper that loads
private environment settings and runs that command:

```cron
0 * * * * /opt/clicksec/bin/ingest-threat-intel
```

Keep secrets in the wrapper's private environment or mounted files, not command
arguments. External scheduling owns the cadence; set it to match
`THREAT_INTEL_INGEST_INTERVAL`. Failures return a nonzero exit status. Avoid
overlapping external runs. In host development the existing task command loads
`.env.development` and enables the in-app cron when
`RUN_SCHEDULED_TASKS_EXTERNALLY=false`:

```sh
yarn dev-task ingest-threat-intel
```

That cron checks once per second, runs immediately on its first tick, then uses
the configured interval. Only one execution runs at a time in that process. The
interval counts from when a run finishes. After a failed run the next attempt
comes after five minutes, or after the configured interval if that is shorter.

MISP receives POST `/attributes/restSearch` with `returnFormat=json`,
`to_ids=1`, the configured `last`, `enforceWarninglist=1`, `deleted=0`, `limit`
and `page`. When snapshot feeds are named it also sends
`order=Attribute.id asc`, because MISP does not sort pages unless asked and
unsorted pages can leave entries out. MISP 2.5 can apply warninglist filtering
after pagination, shortening or emptying a populated source page. The connector
reads `X-Result-Count`, which counts the source page before filtering. It
accepts a single unsigned decimal safe integer between the returned attribute
count and the requested `limit`. An empty attribute list with native count zero
ends the scan; a positive count continues even when the list is empty. Missing,
malformed, duplicated, out-of-range or contradictory counts are treated as
unknown, so even empty lists continue to the request bound unless a later valid
zero count confirms exhaustion.

Paging keeps the same requested `limit` and consecutive page numbers. The limit
is the smaller of the configured page size and the per-run examined cap, so a
cap smaller than one configured page can still make progress. Each run stops at
the examined-attribute cap or at most `ceil(maxIndicators / pageSize) + 1`
requests (101 with the defaults). The request bound also applies to wholly
filtered or unknown-count pages. Returned attributes that fail mapping count
toward the examined cap and skipped counter; warninglist removals that MISP did
not return count toward neither. The connector does not derive these counters
from `X-Skipped-Elements-Count`. Completion counters describe a bounded poll,
not a guarantee that the whole feed was scanned: either bound can stop a run
before confirmed exhaustion.

Each run continues where the previous one stopped, so a feed larger than one
run's bound is still covered over several runs. The next page is kept in
`default.threat_intel_ingest_cursors`, keyed by source name, MISP URL, window
and effective page size; changing any of those starts again at page 1. A run
that reaches the end of the feed starts again at page 1 in the same run and
stops before rereading the page it started on. A page cut short by the examined
cap, or a page that failed, is read again by the next run. Rereading is
harmless, because rows are replaced by indicator. If the saved page can't be
read or written, the run logs a warning and behaves as before, starting at
page 1. A resumed run that finds no attributes at all starts the next run at
page 1, so missing result counts can't strand it past the end of the feed.
Deleting the cursor table only restarts the cycle. Each response is limited to
16 MiB. Redirects are refused. Inserts are batched per page; a later failure can
leave earlier pages inserted, and rerunning is safe.

A timeout, a refused or reset connection, HTTP 429 or a 5xx response retries the
same page twice, after one and then three seconds. Other failures stop the run
straight away. The failure log names the stage, the HTTP status or system error
code, the page, the number of attempts and the progress so far, for example
`MISP ingestion failed at http (HTTP 403, page 1); check the MISP API key and its permissions`.
The stages are:

| Stage     | Meaning                                                         |
| --------- | --------------------------------------------------------------- |
| `config`  | Missing key, bad URL or unreadable CA file                      |
| `tls`     | Certificate or handshake failure                                |
| `network` | MISP could not be reached, or the connection dropped            |
| `timeout` | No complete answer within `THREAT_INTEL_REQUEST_TIMEOUT_MS`     |
| `http`    | MISP answered with a status other than 200, including redirects |
| `size`    | A page exceeded 16 MiB; lower `THREAT_INTEL_PAGE_SIZE`          |
| `parse`   | The body was not a MISP attribute response                      |
| `write`   | Storing indicators in ClickHouse failed                         |

The log never contains response bodies, headers, URLs or transport messages,
because any of them can echo the API key.

Supported MISP types are `ip-src`, `ip-dst`, their `|port` forms, `domain`,
`hostname`, `domain|ip`, `url`, `sha256`, `md5`, `sha1` and their
`filename|hash` forms. `uri` and other types are skipped. Ports in composite IP
attributes use MISP's `address|port` syntax. Domains become lowercase without
the trailing dot; IP literals and networks are canonicalised. Hashes must be
valid hex of the right length. Event and attribute tags are combined. Confidence
defaults to 50; recognised `confidence-level:...` or
`misp:confidence-level="..."` tags accept 0–100, low/medium/high (20/50/80), or
the usual MISP confidence words. The lowest recognised score wins when tags
disagree. Completion logs contain counts for pages, examined, inserted and
skipped attributes only.

First/last seen use attribute `first_seen`/`last_seen` when present, otherwise
the Unix-seconds `timestamp`. Expiry is last seen plus retention days, not time
of polling. Entries of snapshot feeds are the exception, described below. The
replacing key is `(type,value,source)` with `last_seen` as its version. Reads
use `FINAL` before filtering, so they do not wait for merges. Rows stop
exporting immediately at expiry; physical TTL deletion can happen after expiry
plus seven days. The search is not a full MISP revocation sync: deleted,
withdrawn or no-longer-IDS attributes of event feeds disappear only when the
stored indicator expires. Choose retention and search windows accordingly.

## Snapshot feeds

Some MISP feeds, such as blocklist.de, Spamhaus DROP, Emerging Threats and
Feodo, are a full current list kept in one MISP event. For these the date MISP
holds for an entry says little: an entry can be listed for years. Name their
event IDs in `THREAT_INTEL_SNAPSHOT_EVENTS`, for example `12,15,18`. Then:

- an entry counts as seen each time an import finds it on the list, so it does
  not expire while it is listed;
- an entry that leaves the list expires 24 hours after the second complete
  import in a row that did not find it. With hourly imports that is about 26
  hours after it was delisted.

Every other event keeps age-based expiry, including any feed you have not
classified. Do not name an event that collects separate reports, such as those
from Botvrij, CIRCL or DigitalSide.

### Which feeds qualify

Name an event only if its feed has all three of these set in MISP (Sync Actions

> Feeds > Edit):

| MISP feed setting | Why it is needed                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fixed event       | The list stays in one event, with one ID                                                                                                             |
| Delta merge       | MISP removes entries that left the list. **Without it the event only ever grows, and every address that was ever listed would stay blocked**         |
| Auto publish      | The import only returns events published within `THREAT_INTEL_MISP_WINDOW`. An event that changes but is not published again drops out of the import |

If a feed is recreated in MISP it gets a new event ID. Entries of the new event
then expire by age, and nothing in the old event is delisted, until you update
the setting.

### When a list is trusted

An import only delists when it is complete: it read page 1 through to the end
that MISP confirmed, in one run or in consecutive successful runs, and no other
import was active in between. A run that failed, was interrupted, hit a cap or
overlapped another delists nothing. Even a complete import delists nothing for
an event it found empty, missing, or at less than half the size it is known to
have. That feed is reported as `held`. If a list really did shrink that much,
its missing entries expire by age, at most `THREAT_INTEL_RETENTION_DAYS` after
they were last listed. A value that several feeds list stays for as long as one
of them vouches for it.

MISP applies the window to the date an event was last published, so it returns
either the whole event or none of it. It never hides single entries because they
are old. MISP does not publish an event again when a feed has not changed, so a
list that stays the same for longer than the window disappears from the import.
Its entries are then `held` and expire by age. This is also what stops a feed
that has died from blocking addresses for ever: with the defaults, its entries
are gone 60 days after its last change at the latest.

The first complete import after you name an event only records a baseline. The
second starts the 24-hour countdown for everything that is stored for the feed
but was not listed in either import.

### See what was decided

Each decision is logged and kept for 90 days:

```sql
SELECT completed_at, misp_event_id, decision, listed, known, delisted
FROM default.threat_intel_feed_passes
WHERE decision != 'started' ORDER BY completed_at DESC LIMIT 20;
```

| Column     | Meaning                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------ |
| `decision` | `baseline`, `applied` or `held`, as described above. `started` rows are the importer's own notes |
| `listed`   | Entries the import found                                                                         |
| `known`    | Entries thought to be listed, including any that this import did not find                        |
| `delisted` | Stored rows whose expiry was shortened                                                           |

No new row for an hour or more means that no import was complete. The importer
log then says why: `missing-pages` or `overlapping-run`.

The listings are small: a live-sized test with 33,604 entries took 0.4 MB. Rows
are removed about a week after they stop mattering.

The definition of `default.threat_indicators` does not change, and the previous
release can still read and write it. After going back to that release, or after
emptying the setting, entries already stored keep the expiry they have: at most
the retention days from when they were last listed.

## Turn on snapshot expiry on a live server

These steps are for the operator. Nothing here has been run on a live server.
Commands that read MISP take the key from a file, so it never appears in the
shell history or the process list. Set these first, with your own values:

```sh
umask 077; work=$(mktemp -d)
MISP=https://misp.example
printf 'Authorization: %s\n' "$(cat /path/to/misp-key)" > "$work/misp-auth"
printf 'Authorization: Bearer %s\n' "$(cat /path/to/edl-token)" > "$work/edl-auth"
EDL=https://clicksec.example/api/v2/threat-intel
misp() { curl -sS --fail -H @"$work/misp-auth" -H 'Accept: application/json' \
  -H 'Content-Type: application/json' "$MISP/$1" ${2:+-d "$2"}; }
ch() { clickhouse-client --query "$1"; }   # add your own connection options
```

If the MISP certificate is private, add `--cacert` rather than `-k`.

### 1. Find the event IDs

List the enabled feeds. The key needs permission to view feeds; without it, read
the same settings from the Feeds page.

```sh
misp feeds/index | jq -r '.[].Feed | select(.enabled) |
  [.id, .name, .source_format, .event_id, .fixed_event, .delta_merge, .publish]
  | @tsv'
```

A candidate has the source format `freetext` or `csv`, an event ID other than 0,
and true for the last three columns. Feeds with the format `misp` are
collections of separate events and never qualify. Then confirm each candidate by
name:

```sh
misp events/restSearch '{"returnFormat":"json","metadata":1,"eventid":["12","15"]}' |
  jq -r '.response[].Event | [.id, .info, .attribute_count, .published,
    (.publish_timestamp | tonumber | todate)] | @tsv'
```

MISP names such an event after its feed, followed by the word `feed`, unless
someone renamed it. Check that the number of attributes looks like the size of
the list.

| Enabled feed                                  | Name its event?                                                                                                                                                                                                                        |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| blocklist.de, Spamhaus DROP, Emerging Threats | Yes, once all three feed settings are confirmed. If delta merge is off, leave the feed out and report it                                                                                                                               |
| Feodo                                         | Yes, on the same condition. Its list has not changed since March 2026, so MISP leaves it out of the import and it shows as `held` with 0 listed. Naming it does not import old entries; it only matters if the feed comes back to life |
| CIRCL OSINT, Botvrij.eu, DigitalSide          | No. These are separate reports                                                                                                                                                                                                         |

### 2. Check before the upgrade

1. Record what is stored for each event:

   ```sh
   ch "SELECT misp_event_id, count() AS stored, countIf(expires_at > now64(3)) AS active,
     max(ingested_at) AS last_import
     FROM default.threat_indicators FINAL GROUP BY misp_event_id ORDER BY active DESC"
   ```

   `last_import` should be within the last two hours for the events you will
   name. If it is not, wait for a good import first.

2. Check that the importer's ClickHouse account may do what is new:

   ```sql
   CHECK GRANT CREATE TABLE, SELECT, INSERT ON default.*;
   CHECK GRANT OPTIMIZE ON default.threat_indicators;
   ```

   Run these as that account. Both must return 1.

3. Time a sorted page, early and late, and compare with the request timeout (30
   seconds unless changed). Use the importer's own window and page size:

   ```sh
   for page in 1 30; do
     curl -sS -o /dev/null -w "page $page: %{http_code} %{time_total}s\n" \
       -H @"$work/misp-auth" -H 'Accept: application/json' \
       -H 'Content-Type: application/json' "$MISP/attributes/restSearch" \
       -d "{\"returnFormat\":\"json\",\"to_ids\":1,\"last\":\"30d\",\"enforceWarninglist\":1,\"deleted\":0,\"limit\":1000,\"page\":$page,\"order\":\"Attribute.id asc\"}"
   done
   ```

   Stop here if a page takes more than about 10 seconds.

4. Keep a copy of the table, which is only a few megabytes, and of the current
   lists:

   ```sql
   CREATE TABLE default.threat_indicators_before_snapshot AS default.threat_indicators;
   ALTER TABLE default.threat_indicators_before_snapshot REMOVE TTL;
   INSERT INTO default.threat_indicators_before_snapshot
   SELECT * FROM default.threat_indicators FINAL;
   ```

   ```sh
   for list in ip ipv6 domain url; do
     curl -sS --fail -H @"$work/edl-auth" "$EDL/edl/$list.txt" > "$work/before-$list.txt"
   done
   wc -l "$work"/before-*.txt
   ```

### 3. Upgrade

1. Install the new release in the usual way, with the setting still empty. The
   importer then behaves as before. Let one import run and check that it
   succeeds.
2. Add `THREAT_INTEL_SNAPSHOT_EVENTS=<ids>` to the environment of the importer,
   which on the live server is what `clicksec-threat-intel.timer` starts. The
   API does not use this setting.
3. Let the timer run the importer twice, an hour apart. Do not start extra runs
   by hand beside the timer: two at once delist nothing.
4. After the first run every named feed should show `baseline`, and Feodo
   `held`. After the second it should show `applied`. For blocklist.de expect a
   large `delisted` count the first time, about 80,000 if the figures from 23
   December still hold.

If a feed other than Feodo shows `held`, compare `listed` with `known`. Nothing
has been removed, so there is no hurry.

### 4. Check each feed

Do this after the second run, and again about 25 hours later.

```sh
ch "SELECT misp_event_id, count() AS active,
    countIf(expires_at <= now64(3) + INTERVAL 1 DAY) AS leaving, min(expires_at)
  FROM default.threat_indicators FINAL WHERE expires_at > now64(3) AND to_ids
  GROUP BY misp_event_id ORDER BY active DESC"
```

Then compare MISP, the table and the firewall list for one event at a time. This
covers the feeds that hold IPv4 addresses and ranges:

```sh
id=12
curl -sS --fail -H @"$work/edl-auth" "$EDL/edl/ip.txt" | sort -u > "$work/edl.txt"
misp attributes/restSearch "{\"returnFormat\":\"json\",\"eventid\":\"$id\",\"to_ids\":1,\"enforceWarninglist\":1,\"deleted\":0,\"limit\":100000}" |
  jq -r '.response.Attribute[] | select(.type | startswith("ip-")) | .value' |
  sort -u > "$work/misp.txt"
ch "SELECT DISTINCT value FROM default.threat_indicators FINAL
  WHERE misp_event_id = '$id' AND expires_at > now64(3) AND to_ids
    AND type IN ('ipv4', 'cidr') AND NOT position(value, ':')" | sort -u > "$work/table.txt"
wc -l "$work"/{misp,table,edl}.txt
echo "listed but not blocked:"; comm -23 "$work/misp.txt" "$work/edl.txt" | tee "$work/missing.txt" | wc -l
echo "blocked for this feed but not listed:"; comm -23 "$work/table.txt" "$work/misp.txt" | wc -l
```

| Result                                 | Expected                                                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Listed but not blocked                 | Close to 0. Look at what is left in `missing.txt`: only addresses added since the last import, reserved or allowlisted ones, ranges wider than `/8`, and values written differently, such as with a port, should be there |
| Blocked but not listed, after 25 hours | Only entries that left the list in the last 26 hours or so. For blocklist.de that is a few thousand, not 80,000                                                                                                           |

The API keeps a finished list for up to a minute, so allow for that. Record the
result for every enabled feed:

| Enabled feed                                  | What to record                                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| blocklist.de, Spamhaus DROP, Emerging Threats | The two counts above. For Spamhaus the active count should be close to the 1,767 that MISP returned on 23 December, not 68     |
| Botvrij.eu                                    | Active rows for its events. They carry the organisation name CUDESO                                                            |
| CIRCL OSINT                                   | The check below                                                                                                                |
| Feodo, DigitalSide                            | No rows, because neither has published anything within the window. Confirm the date with the `events/restSearch` command above |

### 5. CIRCL event 181

MISP returned 16 attributes of this event on 23 December, but no rows were
stored. The import that day skipped only 8 of 33,604 attributes, so at least 8
of the 16 were written and then disappeared. The code allows two ways for that
to happen:

- The attribute's own date is more than 37 days old. The event was published
  again recently, so MISP returns it, but age-based expiry counts from the
  attribute's date. The row has already expired when it is written, and
  ClickHouse removes it once it is seven days past expiry. This is the likely
  reason, and it is intended: an old report is not a current threat.
- Another event lists the same value. The table holds one row per value, under
  the event that saw it last.

The up to 8 that were skipped have a type or value the importer does not
support. This read-only check shows which it is, and prints no indicator values:

```sh
misp attributes/restSearch '{"returnFormat":"json","eventid":"181","to_ids":1,"enforceWarninglist":1,"deleted":0,"limit":1000}' > "$work/181.json"
jq -r --argjson now "$(date +%s)" '.response.Attribute | group_by(.type)[] |
  [.[0].type, length,
   (map(select((.last_seen // "") == "" and (.timestamp | tonumber) < $now - 37 * 86400)) | length),
   (map(.timestamp | tonumber) | max | todate),
   (map(.last_seen // empty) | max // "no last_seen")] | @tsv' "$work/181.json"
```

The columns are the type, the number of attributes, how many are more than 37
days old, the newest date and the newest `last_seen`. After the upgrade the same
facts are in ClickHouse, because listings are kept for rows that have already
expired:

```sql
SELECT l.type, count() AS listed, max(l.last_seen) AS newest,
  countIf(l.expires_at < now64(3)) AS expired,
  countIf(i.misp_event_id NOT IN ('', '181')) AS stored_under_another_event
FROM (SELECT * FROM default.threat_intel_listings FINAL WHERE misp_event_id = '181') AS l
LEFT JOIN (SELECT * FROM default.threat_indicators FINAL) AS i
  ON l.type = i.type AND l.value = i.value AND l.source = i.source
GROUP BY l.type;
```

### 6. Go back

- To stop delisting, empty `THREAT_INTEL_SNAPSHOT_EVENTS`. To go back further,
  install the previous release as well. No table has to be changed, and the
  three new tables can stay.
- Neither step brings back entries whose expiry was already shortened. If the
  feed still lists them, the next import with the setting on renews them, so
  prefer that. Otherwise put back the copy from step 2, which also brings back
  the stale entries:

  ```sql
  INSERT INTO default.threat_indicators
  SELECT * REPLACE (now64(3) AS last_seen)
  FROM default.threat_indicators_before_snapshot WHERE expires_at > now64(3);
  ```

  Stop the timer first and check that no import is running.

- Once the result is accepted, remove the copy with
  `DROP TABLE default.threat_indicators_before_snapshot`, and delete `$work`.

## Exports

Use the API origin with one of these paths:

| Path                                  | Format                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------- |
| `/api/v2/threat-intel/edl/ip.txt`     | Public IPv4 addresses and CIDRs                                                        |
| `/api/v2/threat-intel/edl/ipv6.txt`   | Public IPv6 addresses and CIDRs                                                        |
| `/api/v2/threat-intel/edl/domain.txt` | Valid lowercase hostnames, one per line                                                |
| `/api/v2/threat-intel/edl/url.txt`    | Palo Alto EDL URLs: `host[:port]/path?query`, no scheme or fragment, no wildcard added |
| `/api/v2/threat-intel/export.csv`     | `value,type,source,confidence,first_seen,last_seen,expires_at`                         |

Authenticate with `Authorization: Bearer <user-api-key-or-edl-token>` or append
`?token=<edl-token>` for firewalls that cannot set headers. URL-encode the
token. The query-token option accepts only the EDL token, not a user API key.
Missing or invalid credentials return 401. Rate limiting is 100 requests per
minute per client IP, including unsuccessful requests. Only GET is supported.

Optional query parameters are `source` (exact source name), `min_confidence`
(integer 0–100, default 0), `max` (positive integer, default and hard cap equal
to `THREAT_INTEL_MAX_INDICATORS`), and `type` (CSV only; one of the eight stored
types). These are parameterised ClickHouse filters. Only `to_ids=true` rows with
`expires_at > now64(3)` are read. Results are deduplicated by value across
sources, choosing the highest confidence, then latest last-seen, then source and
type.

`max` limits deduplicated candidates before local export filtering. Reserved or
allowlisted candidates can make the output shorter; IPv6 CIDR candidates can
also consume the IPv4 list's candidate limit and vice versa. Text entries are
deduplicated and sorted, use LF, contain no comments or headers, and end with LF
(an empty list is one LF). CSV uses RFC4180 quoting and CRLF. Cells starting
with `=`, `+`, `-`, `@`, tab or CR are prefixed with an apostrophe.

IP lists exclude private, reserved, loopback, link-local, multicast, CGNAT,
documentation and broadcast space, including IPv4-mapped IPv6. IPv6 is limited
to global unicast `2000::/3` with special-use ranges removed. Networks wider
than `/8` or overlapping any excluded range are refused. An allowlisted IP or
CIDR excludes any overlapping block CIDR; a domain excludes itself and all its
subdomains, including URL hosts. Invalid allowlist entries fail configuration.
URL entries require an `http://` or `https://` prefix, have no credentials,
whitespace or raw backslashes, and are at most 2048 characters. URL host
allowlisting also works for literal IPs. The IP special-use exclusions apply to
IP EDLs, not CSV or domain/URL exports.

Responses use `Cache-Control: private, max-age=300` and a SHA-256 ETag of the
body. `If-None-Match` returns 304 for unchanged content. `Last-Modified` is the
newest `ingested_at` among exported rows (omitted for an empty result). Allow a
firewall to refresh every five minutes or longer. Do not cache the authenticated
URLs in a public cache.

Example firewall settings, using placeholders rather than real tokens:

```text
Palo Alto: Objects > External Dynamic Lists > Type IP List
  Source: https://clicksec.example/api/v2/threat-intel/edl/ip.txt?token=<URL_ENCODED_EDL_TOKEN>
UniFi Network 11+: External Network List > IP addresses
  URL: https://clicksec.example/api/v2/threat-intel/edl/ip.txt?token=<URL_ENCODED_EDL_TOKEN>
OPNsense: Firewall > Aliases > Type URL Table (IPs)
  Content: https://clicksec.example/api/v2/threat-intel/edl/ip.txt?token=<URL_ENCODED_EDL_TOKEN>
pfSense: Firewall > Aliases > URLs > Type URL Table (IPs)
  URL: https://clicksec.example/api/v2/threat-intel/edl/ip.txt?token=<URL_ENCODED_EDL_TOKEN>
```

Use the IPv6, domain or URL endpoint only where the firewall supports that list
type. Palo Alto URL EDL syntax is not interchangeable with every vendor's URL
table alias syntax; pfSense/OPNsense URL Table (IPs) aliases should use the IP
endpoints. The API enforces its cap, not the firewall's licence/device capacity;
set `max` to the device's supported limit. Test feed loading and intended policy
behaviour on the firewall before enabling a blocking rule. No device testing is
implied by the API tests.

## Find recent exact IP hits

Run this as an authorised operator against the default telemetry schema. That
schema has `Timestamp DateTime64(9)` and `LogAttributes`. Filter ownership as
needed; this operator query is not a team-scoped API. For managed telemetry,
substitute the authorised team's log database and retain the shared
`default.threat_indicators` reference.

```sql
WITH active AS
(
  SELECT DISTINCT value
  FROM default.threat_indicators FINAL
  WHERE type IN ('ipv4', 'ipv6') AND to_ids = true AND expires_at > now64(3)
)
SELECT logs.Timestamp, logs.Body, logs.indicator_ip
FROM
(
  SELECT Timestamp, Body,
    arrayJoin(arrayDistinct([LogAttributes['source.ip'], LogAttributes['destination.ip']])) AS indicator_ip
  FROM default.otel_logs
  WHERE Timestamp >= now() - INTERVAL 24 HOUR
) AS logs
INNER JOIN active ON logs.indicator_ip = active.value
ORDER BY logs.Timestamp DESC;
```

Matching is exact text equality against canonical indicator IPs; normalise
noncanonical IPv6 log values if needed. CIDR matching with `isIPAddressInRange`
is not included. The query finds possible hits and does not create alerts or
block traffic by itself. A persistent `threat_indicator_hits` view is
deliberately not created: the shared table must bootstrap even when
`default.otel_logs` is absent. There is no enrichment of ingested logs, UI,
automatic MISP revocation sync, or automatic firewall provisioning in this
feature.
