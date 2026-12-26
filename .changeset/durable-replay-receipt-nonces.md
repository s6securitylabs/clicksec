---
'@hyperdx/api': patch
---

Persist a random nonce with each replay command and derive ClickHouse receipts from it, preventing a caller or an older hot row from predicting a new command's marker. Preserve the nonce across lost acknowledgements and restart, and hold older unreceipted commands without one for explicit reconciliation. Correct strict Mongo replay intent persistence to store the operation under its schema field.
