---
'@hyperdx/api': patch
---

The role check now judges exactly the path that ClickSec answers. Before, an
address written in an unusual way could let a signed-in person read pages that
their role does not allow.
