---
'@hyperdx/otel-collector': patch
---

Persist a per-destination retry deadline and bounded failure inventory for permanently rejected lifecycle logs. Keep the raw obligation and healthy-peer delivery intact across restart, and avoid counting deferred polls as failed remote attempts. Once failure state is written, older Collectors refuse its v2 store instead of silently erasing the schedule on downgrade.
