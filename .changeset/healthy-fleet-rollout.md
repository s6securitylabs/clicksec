---
'@hyperdx/api': patch
---

Require current Collector health before completing fleet rollouts or reporting successful image upgrades. Request fresh OpAMP state when an active rollout offer changes or its health evidence is missing, stale, or not bound to the applied configuration.
