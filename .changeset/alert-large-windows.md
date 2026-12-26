---
'@hyperdx/api': patch
'@hyperdx/app': patch
---

An alert rule whose window holds more logs than one search may read now reads
that window in parts and adds them up. This works for counts, sums, minimum and
maximum. When you save a rule, ClickSec estimates how much one check reads and
warns you if it comes near the limit.
