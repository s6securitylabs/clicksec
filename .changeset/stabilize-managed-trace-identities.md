---
'@hyperdx/api': patch
---

Remove caller-controlled ClickSec span attributes before computing managed trace transport IDs. This keeps equivalent spans stable across retries while the managed pipeline still stamps trusted identity and team metadata.
