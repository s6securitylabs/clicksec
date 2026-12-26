---
'@hyperdx/otel-collector': patch
---

Reject oversized native archive batches before cloning records and stop at the
wire byte limit without delivering partial output. Preserve exact metric
payloads and existing identities while copying one point at a time.
