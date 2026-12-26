---
'@hyperdx/api': patch
---

Bound repeated full-state health requests with a durable thirty-second cooldown per enrolled agent and offered hash. A new offer remains immediately eligible, while API restarts and concurrent replicas share the same request admission.
