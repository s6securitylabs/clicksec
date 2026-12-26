# Connection managed credentials

New nonempty Connection passwords are encrypted with the deployment's existing
age/key runtime into Connection-owned `PipelineSecret` rows. Each row binds its
team, Connection ID and logical credential revision. Recipient rewrap may change
the row's ciphertext, key ID and wrapping version without changing that logical
revision. Generic pipeline-secret listings, replacement and deletion exclude
owned rows.

The encrypted row receives a majority acknowledgment before Connection creation
or a pointer replacement receives its own majority acknowledgment. Replacement
compares the team, configuration version, prior pointer and logical revision,
then switches the pointer and removes legacy plaintext in one document update.
Failed or unknown acknowledgments and failed comparisons retain encrypted rows;
the source performs no compensating deletion, retry or automatic orphan cleanup.
Orphan retention contributes to the shared recipient reference inventory and
requires deliberate operator reconciliation.

POST with an omitted or empty password keeps the existing empty-authentication
contract. PUT with an omitted or empty password preserves its current
credential. Only a nonempty replacement creates a new owned row. Private
pointer/revision fields are server-owned and removed, together with password, by
both document serialization methods. Public routes retain their existing
authentication and team boundaries.

Runtime consumers resolve a team-owned reference and verify owner, revision,
recipient state and bounded ciphertext before decryption. Malformed references
survive hydration and refuse resolution; a managed reference never falls back to
residual plaintext. Revoked keys, including inconsistent records carrying a
revocation timestamp with a revived state, refuse. Plaintext buffers are
cleared, but the existing client interface still requires a transient JavaScript
password string; this is not a claim of isolated or zeroizable client memory.
Managed ClickSec reader bindings retain precedence over generic Connection
credentials. Delivery readers resolve per snapshot and close each client so
replacement does not leave an indefinite client cache keyed only by Connection
ID.

Plaintext-only legacy rows remain readable during transition. A nonempty
replacement removes that row's plaintext atomically with the pointer switch;
there is no automatic estate migration. Same-process writes use the existing
secret mutation queue. This queue is not a distributed lock: deployment
recipient changes still require operator coordination and stopped application
writers.

The new unit fixtures use memory persistence and fake crypto. Named maintained
integration fixtures were updated for encrypted storage with an explicitly fake
crypto runtime, but their database-clearing harness is unrun. Actual age
interoperability, Mongo acknowledgment/CAS behavior, runtime authentication
after replacement, the legacy estate migration and shared operator
rotation/redaction remain required proofs. Native readiness and M9 teardown
remain open.
