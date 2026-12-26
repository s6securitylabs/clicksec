---
'@hyperdx/api': patch
---

Many queries at the same time no longer fail with status 500 when the ClickHouse
connection has a password. Each query decrypted the password itself, and the
fifth at the same moment was refused. Queries for the same connection now share
one decryption, and others wait for their turn.
