# Team storage policy controls

The Team storage view and authenticated governance API let owners and
administrators review retention values, create legal holds and release an exact
owned hold. Readers and analysts cannot manage policy. The shared server
permission gate applies to internal and external API entry points; a client
cannot supply another team or an effective role.

`GET /governance/storage-policy` returns the current team policy. `PATCH` on the
same path requires its `expectedVersion`, hot/archive retention days and a
non-sensitive reason. The supported policy ranges are 1–3,650 hot days and
1–36,500 archive days. Updating these values preserves active holds and does not
itself delete data.

`POST /governance/storage-policy/holds` requires the current policy version and
a reason. Before admission, the server observes the private UUID-bound managed
ClickHouse database, all eight maintained receipt-clock tables and automatic TTL
across the complete physical table inventory. It also checks actual object-store
versioning and automatic expiry settings. Every published native archive must
have an owned v2 manifest with an exact original VersionId, ETag and byte count;
the server observes those originals, including when a replacement occupies the
current key. Legacy v1 manifests cannot establish protected original authority.

Inspection admits at most 128 manifests and 256 objects within 45 seconds.
Unavailable or larger inventories refuse a new hold. A future recorded sweep
must establish an equally explicit authority before this bound can expand.
Shared Iceberg retention protection remains unavailable until the maintained
catalog snapshot/reference and original-version seam is proven. Its absence
refuses a hold; it is not a declaration that firehose governance is out of
scope.

`POST /governance/storage-policy/holds/:holdId/release` requires the exact owned
hold UUID, current version and reason. Hold creation and destructive storage
admission compete on the same atomic MongoDB policy. An active hold prevents
delete, compact and expire admission for logs, traces and metrics. Additive
archive publication and restore remain allowed. Interrupted destructive receipts
do not expire automatically; they keep policy changes and new holds fenced until
reconciled. Retention executors and independent catalog protection are separate
remaining delivery work and this UI does not claim they are complete.

Each operation records a domain audit intent before effects, with the actor,
role, reason, policy versions, resource and parent HTTP audit correlation. Known
pre-effect refusals finish as failed. A lost post-effect audit acknowledgement
remains pending rather than asserting failure. Responses explicitly allowlist
policy fields; private storage credentials and paths are never returned.

The browser separates cached state by team, user and effective role, hides it
after permission loss and uses fresh versions for mutation requests. Mutations
are not automatically retried. Loading, request failure, physical refusal,
in-flight receipt and hold release each have an explicit state.

Verification records remain in the active plan. The dedicated physical fixture
uses `jest.governance-storage.config.js` so native fetch is captured before
shared HTTP mocks; intercepted browser tests establish UI behavior only.
