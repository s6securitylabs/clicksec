---
'@hyperdx/api': patch
---

Stop reporting an agent as applied while its Collector is not running.

The OpAMP supervisor confirms a remote configuration as applied once it has
handed it over, even when the Collector then refuses it and exits. The fleet
therefore showed such an agent as fresh, in sync and applied while it
collected nothing. The supervisor's health reports are now persisted (the
healthy flag and when an unhealthy spell began, never the error text), and an
applied agent that stays unhealthy for more than a minute is reported as a
failed, drifted rollout.
