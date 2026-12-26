# Offline promotion recipient lifecycle

This source integration supplies a deployment operator command for age recipient
rotation, revocation and destruction. Its source/unit gates and actual operator
proof are pending. Separate-deployment export/import and rollback, real age and
MongoDB serialization, uninterrupted service, native acceptance and M9 teardown
remain UNRUN or OPEN. It does not rotate connection passwords, ingestion keys,
TLS certificates or Collector connection settings.

Run the compiled command from the maintained API build:

```bash
node packages/api/build/pipelines/rotatePromotionRecipient.js
```

With no arguments it previews rotation. Preview reads an existing deployment
keystore and managed-secret cohort; it never initializes or repairs the
keystore, creates a key, lock or operation journal, or writes database
documents/indexes. An absent, foreign-owned, symlinked or nonprivate
root/manifest refuses rather than creating a store. Output contains public key
identities/state, reference count, aggregate ciphertext bytes and the bounded
cohort digest, never secrets or private paths. Preview is an observation, not an
authorization or proof that applications are stopped.

Before applying, back up the keystore and database together through the normal
recoverable deployment procedure. Stop **all** applications, workers and jobs
that use the keystore. Verify the stopped processes independently. `--offline`
records the operator's acknowledgement; the command cannot detect remote apps.
Obtain a fresh preview after stopping them. Supply its exact active ID and
fingerprint, cohort digest, and pending/target ID, state and fingerprint.

```bash
node packages/api/build/pipelines/rotatePromotionRecipient.js \
  --apply --offline --actor operator@example.test \
  --reason 'scheduled recipient rotation' \
  --expected-active '<active-UUID>' \
  --expected-active-fingerprint 'sha256:<43-character-fingerprint>' \
  --expected-target none \
  --expected-cohort-digest 'sha256:<43-character-cohort-digest>'
```

Actor is a bounded identifier. Reason is bounded plain text using letters,
numbers, spaces and basic punctuation. Do not put credentials, private paths,
payloads or connection strings in either field. Arguments are never echoed in
errors. If preview reports a pending recipient, replace `none` with its UUID and
add `--expected-target-state pending` plus `--expected-target-fingerprint`. An
interrupted operation may leave a pending key and partially rewrapped cohort;
that requires deliberate reconciliation and a fresh explicit preview, not an
automatic retry or guessed acknowledgement. The cohort digest binds document
identity, team, name, recipient key, version and ciphertext length.
Managed-secret writes must advance the version; raw database mutation and online
writers are unsupported. It does not hash or expose ciphertext in preview.

Preview retirement with `--operation revoke --target '<retired-UUID>'`, or
`--operation destroy --target '<revoked-UUID>'`. Apply additionally needs all
the offline/actor/reason/active/cohort arguments above, `--expected-target`
equal to `--target`, its exact fingerprint and respectively state `retired` or
`revoked`. Nonzero references and unknown targets refuse. Destruction is
irreversible; retain recoverable backups and finish the overlap/rollback window
before explicitly authorizing it. Old target-encrypted bundles may need the old
recipient even when no managed-secret document currently references it.

Apply shares the existing `promotion-signer-rotation.lock` with the signer
command. This excludes maintained concurrent operator commands; it does not
coordinate with running applications or verify the offline acknowledgement.
Cleanup checks the acquired lock's device/inode and owner before unlinking; a
replacement remains and reports cleanup uncertainty. The deployment owner is
trusted to preserve the private root during the command. An existing lock is
retained and refuses the operation. Do not automatically delete a stale lock,
old key, journal or pending key.

Before key/database effects the command fsyncs a private operation journal with
actor, reason, version, public expectations and initial outcome `unknown`. It
records `complete`, `failed`, `partial` or `unknown` honestly afterward. An
unfinished intent or lost acknowledgement is not evidence of success. Preserve
all journals and determine the actual database and key state before a new
explicit operation. No automatic retry, rollback, key cleanup or guessed resume
is provided. A read/CAS/deadline failure refuses activation and preserves old
and pending keys; a lost external acknowledgement remains unknown.

Restart applications only after reconciling the result. Read public identity,
verify new promotion preview/import and any retained old-bundle decryption on
separate deployments, and prove recovery/rollback from the paired backup.
Measure interruption and retain terminal evidence. Those real operator outcomes
are required before calling recipient lifecycle acceptance complete.
