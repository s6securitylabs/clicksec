---
'@hyperdx/api': patch
'@hyperdx/app': patch
'@hyperdx/otel-collector': patch
---

Keep the fsynced lifecycle record until supported log destinations return their
terminal delivery result. Retry the same pending event identity without adding
a second durable record, and keep buffered file and non-idempotent S3 pipelines
on the stable unsupported mutation path. Update destination copy to describe
the end-to-end durable delivery buffer and Phase 8 replay semantics accurately.
