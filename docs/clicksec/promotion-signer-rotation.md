# Promotion signer rotation

Promotion signing keys belong to the deployment, not to an individual team.
Rotate them through the deployment operator's keystore access, with every app
instance stopped. Do not expose this command through a tenant HTTP route.

1. Record the source deployment's authenticated
   `GET /pipelines/bundles/identity` response. Back up its keystore volume and
   database together using the deployment's normal recoverable backup process.
2. Pause bundle exports and stop **every process** that mounts or writes the
   source keystore: all app instances, workers and one-off jobs. Confirm they
   are stopped. Existing collectors and destination queues remain separately
   operated; this step does not prove uninterrupted API availability. The
   `--offline` flag is an operator assertion, not a process detector.
3. In a one-off container using the same checked app image, `node` user
   (UID/GID 1000) and keystore mount, run the compiled operator command with
   the exact active signer fingerprint from step 1:

   ```bash
   node /app/packages/api/build/pipelines/rotatePromotionSigner.js \
     --offline --expected-fingerprint 'sha256:<43-character-active-fingerprint>'
   ```

   The command refuses a missing manifest or changed active fingerprint. An
   exclusive keystore lock rejects another concurrent invocation; it does not
   coordinate with a running app, which is why step 2 is required. It resumes
   one already-staged signer after an interrupted attempt, retires the old
   signer only after checking its public-key fingerprint and signing a local
   verification challenge. It prints only the previous and active public key
   IDs and fingerprints. Check that the manifest and private keys remain owned
   by the app user and mode `0600` before restarting. If the command fails or
   a crash leaves `promotion-signer-rotation.lock`, inspect its recorded
   container PID and start time, the manifest and process state before a manual
   lock cleanup or retry. Do not replace or delete old keys by hand. If
   activation succeeded but stdout was lost, the old expected fingerprint
   will fail closed on retry; read the public identity after
   restart to establish the result.
4. Restart the source app instances, then check that authenticated identity
   reads show the new signer and the same deployment ID and age recipient.
   Measure and record the API interruption; the command does not claim zero
   downtime.
5. For each authorized target team, register the new source signer through
   `POST /pipelines/bundles/trust` using the new identity's deployment ID,
   signer key ID, fingerprint and public key. Keep the old trust entry active
   or retired while valid old bundles may still be imported. Verify a new
   signed bundle in preview and import before considering the rotation done.
   After the overlap and rollback window, revoke the old trust entry through
   the same route with state `revoked`. Revocation is terminal for that entry.

The source keeps the old signer key in `retired` state for provenance and does
not sign new bundles with it. The target verifies bundles against its own
team-scoped trust entries; source rotation alone does not enroll trust at any
target. Age recipient rotation and managed-secret rewrap are separate
operations. The offline signer command does not rotate ingestion credentials,
TLS certificates or Collector connection settings. It cannot reactivate a
retired signer; rollback requires the recoverable keystore/database backup
from step 1 and a deliberate deployment recovery, not an in-place key switch.
