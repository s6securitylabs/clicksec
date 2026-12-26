# Change one edge Collector's log level in ClickSec 0.3

`ClickSec-0.3.0-dev.1-linux-amd64` adds a small, explicit installation scope:
change a selected edge Collector's own log level, observe its response and
return to the last healthy configuration if it fails. This is a private
development package for synthetic data, not a production release.

The package uses the protected single-node profile. Its manifest names the
`single-node-fleet-v03` scope and enables `CLICKSEC_FLEET_CONFIG_ENABLED` alongside
the existing preview and collection capabilities. The installer checks those
settings together. Do not enable this by clearing the supported-profile setting
or editing a 0.2 package. The 0.2 installation continues to refuse fleet writes.

## Install separately

Use Linux amd64, Python 3, Docker Engine and Docker Compose v2. The images are
included; no developer checkout or registry download is needed. Run as root or
user ID 1000, which the protected preview service requires. Ports bind only to
the local machine. Use a trusted local host and a new installation directory.

Obtain the package and its `SHA256SUMS` fingerprint separately from the owner.
The manifest records the source revision and exact images. Replace `BUNDLE`,
`PIN` and `NEW_TARGET` below; choose a unique `clicksec-` project name.

```sh
python3 BUNDLE/single_node_install.py verify BUNDLE --checksums-sha256 PIN
python3 BUNDLE/single_node_install.py init BUNDLE NEW_TARGET \
  --checksums-sha256 PIN --project clicksec-fleet-trial
```

Open the reported app port at `http://127.0.0.1:APP_PORT` and register a new test
account. In **Fleet → Credentials and enrollment**, issue separate edge and
gateway tokens, each bound to a different new 32-character hexadecimal instance
ID. Obtain this team's ingestion key from **Team settings**. Keep these values
private and matched to their roles. Do not copy another installation's keys.
Create an owner-readable JSON file in this form, with new values:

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

Keep the generated installation files, original keys and all state volumes.
The package also retains the edge OTLP log workflow and sample preview described
in `PIPELINES.md`; this fleet check does not repeat their earlier acceptance.

## Select, apply and observe

Use the session API on the reported API port with a signed-in account whose role
permits fleet changes. An ingestion key or external access key is not a session.
The normal team and role checks still apply.

1. Read `GET /fleet-config` and `GET /agents?limit=100`. Record both Collectors'
   IDs, configuration versions and hashes, and check their fresh healthy contact.
2. Save a candidate with `PUT /fleet-config`, using the current `expectedVersion`,
   a reason and this `content`:
   `{"service":{"telemetry":{"logs":{"level":"debug"}}}}`.
   An empty content object restores the default setting. Other configuration
   fields and image changes are outside this scope.
3. Call `POST /fleet-config/rollouts/preview` with the candidate `toVersion` and
   selector `{"role":"edge","labels":{"compose-service":"otel-collector-edge"}}`.
   Check that only the intended edge is listed. Then start it with
   `POST /fleet-config/rollouts`, the same selector/version, current
   `expectedVersion` and a reason. Keep the returned rollout ID and member list.
4. Observe `GET /fleet-config/rollouts/status` and the agent inventory. Require
   the exact rollout to complete with a matching offered and `APPLIED` hash and
   a new healthy report after the offer. `APPLIED` alone is insufficient. Keep
   the completing response: a later status read may show no active rollout.
   Check the gateway's version and hash before, during and after, including a
   later contact after completion.

The Collector validates the log-level string. An invalid value can make the
selected Collector unhealthy; it must remain visible as failed and must not
become the last healthy version. To recover, use
`POST /fleet-config/rollbacks` with the same edge selector, current
`expectedVersion` and a reason. This targets the actual last-known-good version.
Verify the new rollback ID, received configuration, matching `APPLIED` hash and
fresh healthy contact. Do not repair the status by editing database rows.

## Limits

This scope does not admit gateway targeting, image upgrades, arbitrary Collector
settings, external access-key fleet writes or unrelated advanced operations.
It does not accept additional destinations, every failure/stale-agent case,
credential/certificate changes or full V03-1. Logs and reported health do not by
themselves prove delivery of records.

Complete original-state restore and the existing sharing questions remain open.
Do not use this package with retained operational data or promise full recovery.
The archive H-2 and separate syslog migration operations remain held, with no
retry or substitute recovery path. The owner decides sharing and publication;
these instructions authorize neither publication nor a production change.
