---
'@hyperdx/api': patch
---

Saving an alert result no longer reads the whole alert history, and the list of
a detection's latest findings reads only the newest records. Both slowed down as
the history grew.
