---
'@hyperdx/api': patch
---

Reconcile rollout completion atomically with the observed agent evidence. Concurrently removed or changed agents now prevent last-known-good advancement, and failed reconciliation leaves the active rollout available for retry.
