# Keep a detection finding in a case

`ClickSec-0.3.0-dev.4-linux-amd64` supports one small investigation workflow:
create a named case, attach an ordinary detection's recorded finding and read
it back. The case keeps the values that were measured, the evaluated rule
version, its query and its time range. It uses the recorded execution, not the
rule's current settings. This is a private development package for synthetic
data, not a production release.

The manifest names `single-node-case-v03`. It retains the protected single-node
profile, preview, collection, limited edge configuration and detection history.
It adds `CLICKSEC_CASE_FINDINGS_ENABLED`; the installer checks the release scope
and capability settings together. Packages without this capability still refuse
case routes. The earlier dev.3 package keeps its accepted API-only workflow;
dev.4 adds the browser journey. Do not clear the profile guard or edit an older
package to enable case routes.

## Install separately

Use Linux amd64, Python 3, Docker Engine and Docker Compose v2 on a trusted local
host. Run as root or user ID 1000, which the protected preview service requires.
Images are included; no developer checkout or registry download is needed.
Ports bind only to the local machine. Keep accepted installations unchanged.

Obtain the package and its `SHA256SUMS` fingerprint separately from the owner.
Replace `BUNDLE`, `PIN` and `NEW_TARGET`, and choose a unique `clicksec-` project
name:

```sh
python3 BUNDLE/single_node_install.py verify BUNDLE --checksums-sha256 PIN
python3 BUNDLE/single_node_install.py init BUNDLE NEW_TARGET \
  --checksums-sha256 PIN --project clicksec-case-trial
```

Open the reported app port at `http://127.0.0.1:APP_PORT` and register a fresh
test account. In **Fleet → Credentials and enrollment**, issue separate edge
and gateway tokens, each bound to a different new 32-character hexadecimal
instance ID. Obtain this team's ingestion key from **Team settings**. Keep
these new values private; do not copy credentials from another installation.
Create an owner-readable JSON file with this structure:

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

Use the reported OpenTelemetry Protocol (OTLP) input port to send synthetic logs. `PIPELINES.md` explains
sample processing preview. Keep generated files, original keys and all state
volumes.

## Create a case and attach a finding

In the browser, open **Detections** and select the ordinary test rule. After its
normal scheduled evaluation, open **Findings and delivery**, choose the recorded finding and
select **Investigate finding**. Enter a case name and select **Create case and
add finding**, or choose an existing case. Then follow **Open investigation**.

The case shows what fired first: the measured value, the threshold, the rule
version as it was checked, the saved search condition and the time range in your
time zone. **All details** has the exact time range in UTC and every measured
value. **Condition met** is a separate counter of time windows: one window can
contain nine matching records. Reload the page
or find the case under **Investigations** to read the saved result again. The
case retains those historical details when the current rule changes or is
disabled. This does not copy the underlying log records into the case.

Viewers can read cases; only roles allowed to write investigations can create a
case or add a finding. Unsupported editing, event evidence, timeline and export
controls are omitted. If a case read fails, the page shows the failure and a
retry button. A missing or foreign case stays unavailable.

The session API offers the same limited workflow on the reported API port.
Sign in with an account permitted
to write investigations; an ingestion key or external access key is not a
session. Normal team and role checks apply.

1. Use an ordinary saved-search detection over your synthetic logs. Enable it
   through `POST /detections/RULE_ID/enabled` with the latest `expectedVersion`
   and `enabled: true`. Allow the normal scheduler to evaluate a complete time
   interval. Read `GET /detections/RULE_ID/executions` and
   `GET /detections/RULE_ID/findings`; select the actual recorded finding.
2. Disable the test rule through the same enabled endpoint, using the current
   version and `enabled: false`. Check the returned disabled version. A finding
   can remain in `ALERT` state after disabling; that state is distinct from
   whether future evaluations are enabled.
3. Create a case with `POST /cases`, for example
   `{"name":"Investigate synthetic sign-in errors","summary":"Test records only"}`.
   Keep the returned case `_id`.
4. Attach the finding with `POST /cases/CASE_ID/findings`, sending only
   `{"alertHistoryId":"FINDING_ID"}`. The server reads the owned historical
   execution and finding. It does not accept client-supplied counts or a new
   query range through this supported route.
5. Read `GET /cases/CASE_ID` and `GET /cases`. Check the finding's `executionId`,
   `version`, `ruleSnapshot`, `searchContext` and `lastValues`. Each measured
   value has a `startTime` and `count`. The separate `counts` field counts
   breached windows; it is not the number of matching records. Attaching the
   same finding again returns the case with one attachment.

A missing or foreign case or finding is unavailable. An unverified legacy
finding cannot be attached. Metadata and reference limits still apply. A case
attachment stores historical finding metadata; it does not copy the underlying
log records or prove that they remain available after retention.

## Limits

This supported session scope permits case creation, listing, reading and
ordinary historical-finding attachment. It does not permit editing or deleting
a case, attaching a current rule with a client-chosen range, correlated findings,
event evidence, timelines, notes, export or external access-key case operations.
Those paths remain behind the global installation guard. This guide describes
the supported workflow; it does not claim full V03-2 completion, complete
recovery or release readiness. Exact-package browser proof remains required;
record its results in the private acceptance report. The earlier dev.3 API
package remains separate and unchanged.
A finding without a notification channel does not prove
notification delivery.

Keep accepted installations, original keys, identities, configuration and all
state volumes. Complete original-state restore and sharing questions remain
open; do not promise full recovery or use retained operational data. The second
HTTPS destination remains blocked pending a compliant owned receiver. Both
archive H-2 and the separate syslog migration remain held, without retry or
substitute recovery. The owner decides sharing and publication separately;
these instructions authorize no publication or production change.
