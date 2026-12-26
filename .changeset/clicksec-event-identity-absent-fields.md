---
'@hyperdx/api': patch
---

Stop ClickSec event identity stamping from dropping managed-pipeline records
that lack optional fields.

The identity transform failed on any record without `service.instance.id` or
a body, and because it runs fail-loud the receiver dropped the whole batch.
Every syslog, file log, journald, webhook and Kafka record in a managed
pipeline was affected. Absent inputs are now framed distinctly, while
identities for records that carry those fields are unchanged.
