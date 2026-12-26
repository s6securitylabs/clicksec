---
'@hyperdx/api': patch
'@hyperdx/app': patch
'@hyperdx/common-utils': patch
---

Stop reporting ClickSec use to other companies. The reo.dev browser script and
the usage statistics sent to hyperdx.io are removed, and an old
USAGE_STATS_ENABLED setting has no effect. Browsers now send no telemetry unless
an administrator sets NEXT_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT, which is read when
the server starts. The server's internal collector address is never given to a
browser.
