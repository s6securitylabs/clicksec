---
'@hyperdx/api': patch
---

Freeze rollout targets by enrolled identity. Missing or replaced agents now block completion, and rollback preserves the original cohort. Legacy rollouts without a recorded cohort keep their current offers and require an explicit recovery rollout before they can certify success.
