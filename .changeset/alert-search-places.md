---
'@hyperdx/api': patch
---

When several alert rules are checked in the same minute, a search now waits for
a free place instead of failing the check of its rule. The limit on searches at
the same time stays the same.
