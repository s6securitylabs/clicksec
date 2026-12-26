# Reference smoke-test scopes

The reference smoke suite (`smoke-tests/reference-deployment/`) shares one
`setup_suite` across every `.bats` file in the directory. That setup does a lot:
boots the full reference stack, registers the first team, issues role-bound
OpAMP enrollment tokens, recreates both collectors with bound identities, waits
for **two APPLIED agents**, and waits for ClickHouse transition metrics.

That is correct for fleet, rollout, drift, ingestion and lake suites. It is a
large prerequisite for suites that only exercise authenticated HTTP surfaces.

## `CLICKSEC_SMOKE_SCOPE=api`

Set this to stop `setup_suite` after the stack is booted and a session is
registered, skipping collector enrolment and fleet convergence.

```bash
cd smoke-tests/reference-deployment
CLICKSEC_SMOKE_SCOPE=api bats security-analytics.bats
```

What you still get: a real reference stack (app, ClickHouse, MongoDB, RustFS,
both collector containers running), `REF_API_HOST` / `REF_API_PORT`, and
`REF_COOKIE_JAR` holding an authenticated session for the first team.

What you do **not** get: enrolled collectors, applied remote config, agent
records, or any telemetry flowing.

## Rules

1. **Opt-in and per-run.** The default path is unchanged; every existing suite
   still gets the full fleet setup. Nothing is weakened by default.
2. **A run using this scope cannot claim any fleet, OpAMP, ingestion, rollout,
   drift or lake property.** Those assertions require the full setup, and a
   suite making them must not use this scope.
3. **State the scope in any evidence record.** A smoke result quoted without its
   scope is ambiguous, which is the ambiguity this file exists to remove.

## Why it exists

Added 2026-09-09, after the Phase 9 reference-stack smoke
test (`security-analytics.bats`) could not run: `setup_suite` failed with
"expected exactly two persisted APPLIED agents" in an environment where the
fleet did not converge. The Phase 9 test asserts only on authenticated HTTP
surfaces — detection versions, suppression rules, detection preview and
investigation cases — none of which involve the fleet.

**The unconverged fleet setup is a separate, still-open problem.** This bypass
routes around it for API-scoped suites; it does not diagnose or fix it, and no
fleet claim may be made from a run that used it.

## Suites currently using it

| Suite | Scope | Why |
|---|---|---|
| `security-analytics.bats` | `api` | Phase 9 surfaces are authenticated HTTP only |
