---
'@hyperdx/api': patch
'@hyperdx/common-utils': patch
---

Bind ClickSec ClickHouse replay receipts to the team, pipeline and command, and reconcile only rows carrying that operation's receipt. Recompute canonical log content from stored fields for exact reads so a replay beside an older hot row does not produce a false collision from an insert-time materialized hash.
