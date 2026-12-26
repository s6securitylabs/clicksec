---
'@hyperdx/api': patch
---

Disable cluster-wide usage statistics when any ClickSec managed reader or writer
configuration is present, including incomplete settings. Prevent new inventory,
credential and telemetry transport access; preserve generic behavior when all
managed settings are absent. Existing in-flight work is not cancelled.
