---
'@hyperdx/api': patch
'@hyperdx/common-utils': patch
---

Use the opt-in server-owned ClickSec read binding for MCP ClickHouse tools.
Managed requests use the team's restricted credential and database, while
unbound Connections and Sources outside the verified database fail closed.
