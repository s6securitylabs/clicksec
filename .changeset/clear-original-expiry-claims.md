---
'@hyperdx/api': patch
---

Fence every original archive expiry claim with a private token so a stale worker cannot renew, record receipts or reconcile a replacement claim that reuses its name. Support the full reviewed archive-retention policy range while retaining exact storage-clock age authority.
