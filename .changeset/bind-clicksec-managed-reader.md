---
'@hyperdx/api': patch
---

Add an opt-in server-controlled ClickSec reader binding for authenticated SQL proxy, Prometheus, MCP, alert, External API v2 search/chart, and case-evidence paths. When enabled, requests require the bound Connection and Source database and use the operator's restricted ClickHouse host, database, and credential; missing or invalid bindings fail closed. These read-path slices do not migrate historical data or change the shipping reference ingress.
