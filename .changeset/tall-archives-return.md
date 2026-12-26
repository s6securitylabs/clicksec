---
'@hyperdx/api': minor
'@hyperdx/app': minor
---

Add bounded native Parquet archive exports, checked immutable manifest reads and
repeated restores through the existing durable lifecycle operation. Preserve
logs, spans and every native metric family, and pin long replay to immutable
Iceberg metadata. Archive publication and restore consult team storage policy;
historical restores require managed hot tables without automatic event-time
expiry.
