# Edit and restore a detection in ClickSec 0.3

`ClickSec-0.3.0-dev.2-linux-amd64` supports editing an ordinary detection,
reading its recorded versions and restoring an earlier definition. A restore
creates a new version and leaves the rule disabled. This is a private
development package for synthetic data, not a production release.

The manifest names `single-node-detection-v03`. It keeps the protected
single-node profile, preview, collection and limited edge configuration, and
adds `CLICKSEC_DETECTION_HISTORY_ENABLED`. The installer checks these settings
together. Do not clear the profile guard or modify a 0.2 package to enable
rollback. The 0.2 installation still refuses it.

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
  --checksums-sha256 PIN --project clicksec-detection-trial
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

Use the reported OTLP input port to send synthetic logs. `PIPELINES.md` explains
sample processing preview. Keep generated files, original keys and all state
volumes.

## Edit, compare and restore

Use the session API on the reported API port with a signed-in account permitted
to edit detections. An ingestion key or external access key is not a session.
Normal team and role checks apply.

1. Create a named saved search over your synthetic records with
   `POST /saved-search`. Create a disabled rule with `POST /detections`, using
   `source: "saved_search"`, its `savedSearchId`, a count threshold and
   `channel: {"type": null}`. Creation returns the rule ID and version 1.
2. Read `GET /detections/ID` and `GET /detections/ID/versions`. Preview the
   definition with `POST /detections/preview`. Send its `savedSearchId` and
   `query`, put the threshold and interval fields inside `detection`, and supply
   UTC `from`/`to` times aligned to complete evaluation intervals. Use no more
   than seven days or 200 intervals. Preview reads records without recording
   a detection execution.
3. Edit with `PATCH /detections/ID`. Send the complete definition and the latest
   `expectedVersion`; change the stored `query.where` predicate to compare
   results. The saved rule stays disabled and gets a new recorded version.
   Read it back and preview the returned definition over the same range.
4. Restore with `POST /detections/ID/rollback`, for example
   `{"expectedVersion":2,"targetVersion":1}`. Read the rule and versions again.
   The restored definition becomes version 3, remains disabled and retains
   versions 1 and 2. Preview it over the original range.

Use the returned version for each change. A stale version returns 409 and
changes nothing; reload before deciding whether to try again. References must
still belong to your team. A missing or foreign rule is unavailable; a recorded
reference that is no longer available prevents the restore. Do not repair
history by editing database rows. Review a restored definition before choosing
whether to enable it; this journey does not enable scheduling or notifications.

## Limits

This capability permits only ordinary session detection rollback. Stored
correlation rules, legacy-alert rollback, external access-key rollback, cases
and unrelated advanced operations remain outside this supported scope. Preview
and version history do not prove scheduled alerts, notifications, correlation,
case investigation or full V03-2 acceptance.

The additional HTTPS destination is still blocked pending a compliant owned
receiver. Complete original-state restore and sharing questions remain open.
Do not use this package with retained operational data or promise full recovery.
Both archive H-2 and the separate syslog migration remain held, with no retry
or substitute recovery. Sharing, publication and production changes require
the owner's separate decision.
