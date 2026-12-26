# Managed investigation acceptance

This dedicated Playwright fixture starts the actual API entrypoint and Next
production application against its own disposable managed ClickHouse, Mongo
replica set and versioned RustFS bucket. It uses real browser sessions and HTTP
endpoints. It does not intercept API responses or replace authentication,
readers, notification delivery, persistence or reconciliation.

From the repository root, install immutable workspace dependencies and build the
shared package first:

```bash
yarn install --immutable
NX_DAEMON=false NX_SKIP_NX_CACHE=true yarn build:common-utils
NX_DAEMON=false yarn workspace @hyperdx/api build:e2e
HDX_PREVIEW_INLINE_API=false NEXT_PUBLIC_IS_LOCAL_MODE=false \
  NEXT_PUBLIC_CLICKHOUSE_BUILD= NEXT_PUBLIC_HYPERDX_BASE_PATH= \
  NEXT_DIST_DIR= NX_DAEMON=false yarn workspace @hyperdx/app build
cd packages/app
yarn playwright install chromium
CI=true NX_DAEMON=false ../../node_modules/.bin/playwright test \
  --config tests/e2e/investigation/playwright.investigation.config.ts
```

Docker must be running, with these existing images available locally:
`clickhouse/clickhouse-server:26.8-alpine`, `mongo:8.0-noble` and
`rustfs/rustfs:1.0.0-rc.5`. The fixture uses `--pull never`, allocates its own
ports and creates private owned configuration files. It removes its own API,
Next processes, containers and configuration on success or failure. No running
development, integration or reference stack is reused.

The API build is required for all three journeys. Investigation starts the
source entrypoint and managed registration invokes the fixed packaged
provisioning worker. Retention starts `build/index.js`, including its automatic
scheduler. An absent worker build refuses startup. The separate Next production
build must also match the checked out source and use the normal API-backed mode;
the fixture starts `next start`, requires its own `.next/BUILD_ID` and bounds
every startup health fetch independently of the overall setup deadline.

The journey registers a managed owner, invites an analyst, creates and edits a
disabled detection, tests a fixed complete UTC window against real managed
storage, enables it, and runs the production evaluator and provider. Native
events are seeded through the disposable tenant's trusted writer; the fixture
supplies only the evaluation clock so cold browser startup does not move the
intended query window. The actual receiver acknowledges one notification and
then loses a second HTTP acknowledgement, which the analyst reconciles through
the workspace without resending it.

The analyst creates and edits a case, attaches the actual historical finding,
checked hot event and published v2 archive reference, saves an evidence note,
and opens the search pivot to verify source, UTC range and predicate, including
exclusion of an actual event outside the saved filter. The fixture physically
overwrites the archive key before attachment, edits the current rule, deletes
the Source and truncates hot storage. The case timeline and export must retain
the original rule and original versioned archive object, while unavailable hot
evidence remains explicitly unavailable. Actual role change and membership
revocation must remove UI controls and refuse existing session requests.

The owner also visits Team Usage against the same actual storage. The measured
archive total must equal the published original objects, despite the overwritten
current key. Estimates remain unknown until explicit currency and prices are
supplied; analyst and viewer requests to the audited usage endpoint are refused.

The retention journey reviews the policy and a legal hold through Team Storage,
confirms a reason and the reviewed version, and queues the actual automatic
scheduler. The fixture seeds all eight tables with old storage receipts carrying
current event times and new receipts carrying year-2000 event times. It pauses
only its own first table, observes a real journaled physical mutation, kills the
packaged API with SIGKILL, resumes that table and restarts the same API/session
configuration. The unchanged 60-second lease must expire before the automatic
scheduler takes over. All eight old cohorts must expire, all eight late current
arrivals must survive, and the original attempt must retain exactly one physical
mutation. Completion requires eight receipts, the audit outcome and fence
release. The overwritten archive original remains readable. A real administrator
is then revoked to viewer and the same session must lose the controls and
receive 403 responses. No helper calls the retention worker or changes its
lease.

The cancellation journey pauses an owned logs mutation, moves its original table
and creates a replacement before the automatic scheduler records the uncertain
outcome. An administrator confirms cancellation through Team Storage. The actual
pending original must refuse cancellation with 409 and retain the policy fence.
After that original drains, a fresh reasoned confirmation must cancel the job,
preserve its partial receipts and release the fence atomically. The replacement
row and current late arrival remain, the original expired cohort is removed, and
there is exactly one original physical mutation. The durable run and
cancellation audits, pinned archive original and real role revocation are also
checked. No fixture invokes a retention worker or changes its job state.

All tests have zero retries and are excluded from the normal Playwright stack
configuration. Trace and screenshot artifacts are retained on failure under
`packages/app/test-results/investigation-product`. The fixture's private IPC
channel controls only owned telemetry/receipt setup, fixed evaluation time,
physical object overwrite, storage removal, original-table movement and API
crash/restart; product mutations use the public API.
