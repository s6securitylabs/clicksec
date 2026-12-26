---
'@hyperdx/api': patch
---

Use the opt-in server-owned ClickSec read binding for ClickHouse-backed Prometheus queries. Bound requests use the team's restricted host, credential and database; missing or mismatched bindings fail closed. The external Prometheus path remains available when managed mode is fully unset.
