---
'@hyperdx/api': patch
---

Retain the SELECT aliases used by a detection evaluation when attaching its
historical finding to an investigation, so reopening the saved predicate uses
the evaluated query rather than a later rule definition.
