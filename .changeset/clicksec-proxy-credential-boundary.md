---
'@hyperdx/api': patch
---

Keep authenticated ClickHouse proxy requests bound to the selected Connection's credentials by stripping client-supplied ClickHouse authentication headers and URL parameters. This closes key injection through a Connection with an empty stored password.
