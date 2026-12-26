---
'@hyperdx/api': minor
'@hyperdx/app': minor
'@hyperdx/otel-collector': minor
---

Alert rules on logs now count each log when it arrives, so a log that arrives
late is still counted, and only once. Before, a rule missed every log that
reached the database after its window was checked.

Update the Collector: it adds the index that this needs and fills it in the
background. Until that is done rules work as before, and then they change by
themselves. These rules alert one minute later than before, so that logs still
being written are counted too. A finding shows when the logs arrived and the
times written in them, and the rule's page says which time the rule uses.

Rules with hand-written SQL, and rules on metrics, traces, your own tables,
summary tables, sources that remove repeated events, and related events, still
use the time in the event.
