---
'@hyperdx/api': patch
---

Allow trusted background recovery to reuse a privately persisted audit intent only when every recorded authority and operation field matches. Refuse foreign, changed, denied or failed intents, and retain resource versions for review.
