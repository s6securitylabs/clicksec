---
'@hyperdx/api': patch
---

Strip caller-supplied ClickSec tenant, event identity, and replay markers from
managed resource and scope attributes across logs, metrics, and traces. Remove
caller event IDs from metric points while preserving trusted team attribution
and metric series identity.
