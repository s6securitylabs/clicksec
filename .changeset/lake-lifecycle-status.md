---
'@hyperdx/api': patch
---

Add authenticated, tenant-scoped lake lifecycle status with separate accepted,
committed, rejected, replayed, and restored counts. Missing, stale, partial, or
mismatched archive evidence remains visibly non-healthy.
