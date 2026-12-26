---
'@hyperdx/api': minor
---

Add persistent team storage policies and legal hold admission across logs,
traces and metrics. Additive archive and restore preserve held evidence;
destructive storage operations require an exclusive fence that cannot race hold
creation or silently expire after interruption.
