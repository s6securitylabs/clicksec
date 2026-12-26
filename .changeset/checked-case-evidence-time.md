---
'@hyperdx/api': patch
---

Derive investigation evidence chronology from checked telemetry rows rather than
caller timestamps. Keep unverified or unsupported clocks unknown, and preserve
previously verified event time when evidence becomes unavailable.
