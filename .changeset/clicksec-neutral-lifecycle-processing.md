---
"@hyperdx/api": patch
---

Compile gateway log normalization after durable lifecycle storage so held logs
pass through the selected revision's processors during recovery. Preserve the
connector's canonical identity and omit asynchronous batching on this path.
