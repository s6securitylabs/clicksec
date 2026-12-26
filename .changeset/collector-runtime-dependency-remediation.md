---
'@hyperdx/otel-collector': patch
'@hyperdx/api': patch
---

Rebuild the Collector and OpAMP supervisor with checksum-verified source and
patched Go runtime dependencies. Apply the same verified Collector graph to the
isolated pipeline preview binary.
