# Gateway identity and the incarnation guard

## What the guard does

A supervisor-mode gateway persists an **incarnation** —
`<gateway-id>-<32 hex>` — in `/etc/otel/supervisor-data`. On every start it
checks that the persisted incarnation belongs to its current gateway id. If not,
it refuses to start.

This is deliberate. The gateway's queue directory holds undelivered telemetry
owned by a specific incarnation. A different incarnation reopening that state
could double-deliver or silently drop it, so startup fails closed.

## The rule

**Assign `OPAMP_AGENT_INSTANCE_ID` before the gateway's first boot.**

The gateway id is `OPAMP_AGENT_INSTANCE_ID`, falling back to the compose service
name when unset. If the gateway boots without an instance id it writes an
incarnation under the *fallback* name — and the moment the real id is supplied,
the guard sees a mismatch and the gateway will never start again.

## The failure this caused (found 2026-09-09, Phase 9.1)

The reference deployment's two-stage bring-up did exactly this:

1. `docker compose up -d --build` with no instance ids set → the gateway wrote
   `otel-collector-<random>`.
2. The suite then issued enrollment tokens, exported
   `GATEWAY_OPAMP_AGENT_INSTANCE_ID=00000000-…-0001`, and recreated the
   collector.
3. The gateway compared `otel-collector-<random>` against the expected prefix
   `00000000-…-0001-` and refused to start, in a restart loop, permanently.

The visible symptom was the reference smoke suite failing with **"expected
exactly two persisted APPLIED agents"** — never any agents, because the gateway
never started. It reproduced on a completely clean stack with all volumes
removed, so it was not stale state.

**Fixed** by exporting both instance ids before the first `docker compose up` in
`smoke-tests/reference-deployment/setup_suite.bash`, and by making the guard's
error message say what mismatched and what to do.

## If you hit this

The message now prints the persisted incarnation and the expected prefix.

- **If the queue holds undelivered data**, do not delete the state. Restore the
  gateway's original identity so it matches the persisted incarnation, let the
  queue drain, then change identity deliberately.
- **If the gateway has never delivered anything** (a fresh install that simply
  booted before its identity was assigned), removing the supervisor-data and
  queue volumes together is safe — they must be removed *together*, never one
  without the other.

## Applies to any deployment

This is not a test-harness quirk. Any installation that starts the gateway
before assigning its OpAMP instance id will wedge the same way, including one
that follows the reference flow. Provision identity first.
