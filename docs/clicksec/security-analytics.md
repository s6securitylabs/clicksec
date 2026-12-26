# Security analytics

What the detection, suppression, preview and case surfaces do — and what they do
not. These foundations were written 2026-09-09; the current delivery status
below was reconciled 2026-10-07 against the implemented surfaces.

## Detections

A detection **is** a HyperDX Alert. There is no separate detection collection,
scheduler or notification path; a parallel engine would violate the Phase 1
architecture guard and duplicate the proven evaluation loop.

Upstream already provides threshold types (`above`, `below`, `between`, …),
`groupBy` per-entity evaluation, `numConsecutiveWindows` multi-window firing, a
manual `silenced` mute, and per-group evaluation history.

**Phase 9 adds provenance.** Every create, update, delete and rollback records a
version with actor, timestamp, reason and a before/after snapshot of the rule
definition, reusing the fleet/pipeline version-history substrate (`'detection'`
joined `VERSION_HISTORY_ENTITY_KINDS`).

- `GET /alerts/:id/versions` — version history, newest first.
- `POST /alerts/:id/rollback` — restore a version; the restore appends a new
  version and never rewrites history. A stale `expectedVersion` returns 409.

Provenance covers the internal API, the external API v2 and the MCP `saveAlert`
tool, so an edit through any route is recorded.

Snapshots capture the **rule definition only**. `state`, `silenced` and
`executionErrors` are excluded: recording evaluation state would make an
unchanged rule appear edited every window.

`AlertSource` was deliberately **not** extended. It is a published OpenAPI
schema component, a Zod discriminated union, an MCP tool input and an IaC
predicate; adding a member would be a breaking API change for a feature that
does not need one (D-P9-08).

## Suppression

Rule-driven suppression is **distinct from the manual `silenced` mute** and from
`numConsecutiveWindows`. All three exist and mean different things:

| Mechanism               | Meaning                                                     |
| ----------------------- | ----------------------------------------------------------- |
| `numConsecutiveWindows` | Only fire after N consecutive breaching windows             |
| `silenced`              | An operator muted this detection until an explicit time     |
| Suppression rule        | Automatically withhold repeat notifications within a window |

`/suppression-rules` CRUD. One enabled rule per detection (unique partial
index), window bounded to 24h.

Three things are **never** suppressed, because suppressing them would make a
broken or recovering system look healthy:

- **ERROR evaluations** — a failing detection stays loud.
- **Resolutions** — operators must learn that a firing ended.
- **Anything when the last firing appears future-dated** — clock skew or an
  out-of-order write, not a real recent firing.

Suppression is **per group key**: suppressing `host-a` does not blind `host-b`.

A suppressed window is **recorded, not dropped**: `AlertHistory.suppressed` is
set, the UI shows a distinct "Suppressed by rule" badge, and
`hyperdx.alerts.suppressed_notifications` makes suppression volume alertable. A
silent suppression path would be a false-health failure.

The suppression window is measured against the **evaluation time**, not wall
clock, so a backfilled or replayed evaluation measures against the time it is
evaluating for. Lookup failures **fail open** (notify) and emit
`hyperdx.alerts.suppression_failures`: withholding on an infrastructure error
would be a silent miss.

## Detection preview

`POST /alerts/preview` evaluates a draft detection against fixture windows and
returns per-window, per-group would-fire results.

It reuses the **same** `doesExceedThreshold` as the real evaluation loop, so
preview and production cannot disagree about whether a value breaches. The
consecutive-window rule mirrors the loop's and is documented as a mirror.

Side-effect free: no `AlertHistory` write, no detection mutation, and it cannot
reach a webhook because it never invokes the notification path. Beyond 200
windows the request is **rejected**, never silently truncated. An empty fixture
set reports "evaluated nothing", explicitly not a pass.

The original fixture preview remains a compatibility surface. The current
[`/detections` workspace](detection-workspace.md) calls a bounded, query-backed
preview through `POST /detections/preview`, then requires successful testing
before enablement. It also exposes version history, rollback, suppression, mute
and delivery reconciliation. The recorded packaged analyst journey exercises
create/edit/test/enable and uncertain delivery reconciliation; full operator
browser coverage for suppression, mute, rollback, both correlation shapes and
negative evaluation outcomes remains acceptance work.

## Investigation cases

`/cases` CRUD plus `/:id/evidence`, `/:id/timeline`, `/:id/export`. UI at
`/cases`.

Evidence is stored as a **reference** — `(sourceId, eventId)` using the Phase 8
deterministic ClickSec event id — not a copy of the event, so it survives replay
and dedup. Adding the same evidence twice is idempotent.

The timeline is **derived at read time and never stored**, so it cannot drift
from the event store as events expire.

**Unavailable evidence degrades visibly.** A reference that cannot be resolved
is retained, marked `available: false`, counted in
`total`/`resolved`/`unavailable`, sets `partial: true`, and renders as a
labelled row under a plain-language warning. Dropping it would let a case
silently shrink as its data aged out and present a partial investigation as a
complete one. The resolver never fabricates a placeholder, and on query failure
logs and leaves entries unresolved — so infrastructure failure renders as
"unavailable", never as "this evidence does not exist".

Export includes unavailable markers so a re-read reproduces the same set.

Entity pivots are extracted from resolved events only.

The checked resolver queries real hot or pinned archive storage. Search results
and the archive form can attach references through the UI. New evidence time
comes from the checked row and captured Source clock, with unknown chronology
kept explicit ([time contract](case-evidence-chronology.md)). Evaluated findings
retain SELECT aliases and rule metadata; historical correlations retain both
entity-scoped candidate queries and the first-stage lookback
([candidate contract](correlation-finding-candidates.md)). Candidate queries do
not reconstruct exact matched pairs.

## Current boundaries and remaining acceptance

- **SEC-04** implements the finite `same-entity-window.v1` and `ordered-pair.v1`
  shapes over one owned, unsampled admitted log or trace Source. Real storage
  and evaluator proofs exist; packaged operator correlation journeys remain.
- **SEC-09** exposes source-aware case pivots across logs, traces and metrics.
  The complete real cross-signal browser journey remains unverified.
- A general rule DSL or scripting engine remains outside the active scope.

The recorded packaged investigation journey covers real sessions, a queried
finding, original-version archive evidence through same-key overwrite, hot
truncation, Source deletion and access revocation. Its controlled fixture writer
and evaluator invocation do not prove native Collector ingress or automatic
scheduler behavior. Evolving search/live-tail and the full unavailable,
conflicting, legacy and expiry browser matrix remain acceptance work.
