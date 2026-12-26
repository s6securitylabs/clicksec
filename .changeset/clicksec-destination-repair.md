---
'@hyperdx/api': patch
'@hyperdx/otel-collector': patch
---

Add authenticated, paged ClickSec destination failure inventory and exact operator redrive commands. The Collector retains raw failed events and durable command receipts across restarts; the API records operator intent and requires recent failure evidence before issuing a redrive.
Keep the first completed failure inventory page immutable when a restarted Collector sends a later snapshot for the same request, while still rejecting conflicting responses from the same capture time.
