---
'@hyperdx/common-utils': patch
'@hyperdx/api': patch
---

Scope both exact-read row branches to the server-derived team as well as the
collision guard. Tenant-bound exact reads now exclude unmarked legacy rows
whose ownership cannot be established from stored ClickSec metadata. Exact-read
sources without a server-derived binding now refuse queries; explicit internal
maintenance reads can still inspect legacy rows.
