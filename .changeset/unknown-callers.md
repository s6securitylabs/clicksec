---
'@hyperdx/api': patch
---

Callers without a valid session or access key may send at most 4 KB, which is
enough to sign in, register or join a team. Anything larger gets 401, or 413
when it does not state its length or is compressed.
