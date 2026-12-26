# Ownerless team recovery

New registration establishes the first owner. Existing ownerless teams require
an explicit offline operator action; legacy lifecycle flags never imply ownership.
The recovery command has no HTTP route.

Build the API, use the metadata database for the intended deployment, and obtain
the exact team ID, an existing member ID and current `governanceRoleVersion`
(missing on old teams means zero). Supply a non-sensitive reason. First preview:

```bash
node scripts/clicksec/bootstrap-owner.mjs \
  --team TEAM_ID --user USER_ID --expected-version 0 \
  --reason 'Recover administration for this owned legacy team'
```

The command requires `MONGO_URI` from the deployment environment. Preview returns
only the reviewed identities, current role, owner count and expected version;
it writes neither a role nor an audit record. Review these values, then repeat
the identical command with `--apply` to perform the intended operation.

Apply refuses foreign members, existing owners and stale versions. A transaction
updates the same team version used by regular role changes, grants the selected
member the explicit owner role, increments their role version and completes the
durable audit outcome. It preserves the immutable legacy lifecycle flag.
Competing operators can establish only one owner.

An uncertain transaction result is not success. Check the returned correlation
ID when available and the team's audit ledger before retrying. Pending receipts
remain visible for reconciliation; they do not expire automatically. A failed
audit completion inside the transaction rolls back the role and team version.

Local verification on 2026-10-06 used an owned MongoDB replica-set fixture:
five bootstrap cases passed, including simultaneous operators and an injected
audit-outcome failure. Seven existing audit recovery cases also passed. No
operating deployment or historical team was modified by this verification.
