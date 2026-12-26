---
'@hyperdx/app': patch
---

Keep successful image-intent saves attached to the returned configuration version, so an operator's own save does not produce a false concurrent-change warning. Continue blocking edits when a newer independent update is observed.
