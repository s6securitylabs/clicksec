---
'@hyperdx/api': patch
'@hyperdx/app': patch
---

Save pipeline routes that have a condition or "Continue after match", and the
file and Kafka source settings that were refused the same way. Let a pipeline
that was never turned on have its destinations changed or removed, and let it be
deleted from the Pipelines page. Explain in plain words why a change is refused.
