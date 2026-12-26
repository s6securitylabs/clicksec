---
'@hyperdx/api': patch
'@hyperdx/app': patch
---

Retain both evaluated correlation candidate queries in investigations, including
the original first-stage lookback, entity, SELECT aliases and Source clock.
Preserve the evaluator's exclusive end time. Show separate candidate links and
withhold them when that authority is unknown or the current Source has changed.
