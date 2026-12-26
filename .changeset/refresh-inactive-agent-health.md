---
'@hyperdx/api': patch
---

Refresh missing or expired receipt-bound Collector health even when no rollout is active. Request full state only from agents that advertise health and remote-config reporting, and assess excluded agents against their own offer time.
