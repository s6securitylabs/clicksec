---
'@hyperdx/api': minor
'@hyperdx/otel-collector': minor
---

Persist each enabled remote ClickSec pipeline destination in its own bounded
`file_storage` sending queue. Queue identity is stable across display-name and
ordering changes, role-specific named volumes survive collector recreation, and
backlog-changing mutation returns stable `phase8-drain-required` and leaves the
pipeline unchanged. Creation and queue-preserving edits remain available.
Stored delivery metrics remain visibility only and never authorize mutation.
