---
'@hyperdx/api': patch
'@hyperdx/app': patch
'@hyperdx/common-utils': patch
---

Add audited original-version archive expiry controls, owned archive selection,
durable worker recovery and strict public receipt contracts. Refuse young
originals using observed storage age and remove cached archive consent on access
loss. Preserve the owning API server during graceful worker shutdown.
