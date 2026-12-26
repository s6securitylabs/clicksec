---
'@hyperdx/api': patch
'@hyperdx/app': patch
---

Require a distinct acknowledgement for each fleet rollout, including rollbacks to identical configuration. Retain receipt generations in durable assignments, fence stale offers and reconciliation, and block legacy operations until an explicit recovery rollout establishes fresh proof.
