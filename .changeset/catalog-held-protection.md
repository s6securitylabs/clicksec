---
'@hyperdx/api': patch
---

Refuse legal hold admission when a team has a configured native Firehose
destination whose catalog objects do not yet have verified retention protection,
including when the deployment has no catalog URL or the destination is disabled.
