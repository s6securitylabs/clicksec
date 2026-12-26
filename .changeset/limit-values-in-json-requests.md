---
'@hyperdx/api': patch
---

The API now limits how many values one JSON request may hold (250,000) and
answers 413 above that, so that a single very large request uses less memory.
Even very large dashboards stay below the limit.
