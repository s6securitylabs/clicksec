---
'@hyperdx/api': minor
'@hyperdx/app': minor
'@hyperdx/common-utils': minor
---

Add security analytics: detection provenance, suppression, preview and investigation cases

Detections are now versioned. Create, update, delete and rollback of an alert
record an immutable history entry with actor, timestamp, reason and a
before/after snapshot of the rule definition, reusing the existing
version-history substrate. This covers the internal API, the external API v2 and
the MCP `saveAlert` tool. Deletes cascaded from removing a saved search or
dashboard record a tombstone on a best-effort basis; a mutation whose actor
cannot be resolved is applied without a record and is logged and counted rather
than passing silently. New `GET /alerts/:id/versions` and
`POST /alerts/:id/rollback` expose and restore that history; a rollback appends a
version rather than rewriting history, and a stale expected version conflicts
rather than silently overwriting. Provenance covers the internal API, the
external API v2 and the MCP `saveAlert` tool.

Rule-driven suppression is available at `/suppression-rules`, distinct from the
existing manual silence and from multi-window firing. Suppression is scoped per
group key, bounded to a 24 hour window, and never applies to failed evaluations
or resolution notifications. A suppressed window is still recorded and is
surfaced in the UI as "Suppressed by rule", separate from "Silenced".

`POST /alerts/preview` evaluates a draft detection against fixture windows using
the same threshold logic as the real evaluation loop, with no side effects.

New investigation cases at `/cases` collect evidence as references, assemble a
timeline at read time, support entity pivots and export evidence. Evidence whose
underlying event is no longer retrievable is reported as unavailable rather than
omitted, so a case cannot silently shrink as its data ages out.
