---
'@hyperdx/api': patch
---

Keep the API session Cookie away from a client-selected ClickHouse Connection host, and prevent that host's `Set-Cookie` response from changing the API origin's cookies. The authenticated proxy continues to use the selected Connection for SQL requests.
