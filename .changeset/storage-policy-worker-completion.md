---
'@hyperdx/app': patch
---

Refresh the storage policy while a destructive worker holds its mutation fence, so completed retention and archive-expiry jobs release the operator controls without reloading the page.
