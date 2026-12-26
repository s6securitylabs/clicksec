---
'@hyperdx/api': minor
'@hyperdx/common-utils': patch
'@hyperdx/otel-collector': minor
---

Add bounded real-Collector pipeline previews and signed, target-encrypted
promotion bundles with ordered admission, atomic import, immutable history,
idempotent receipts, a shared strict export request contract, and exact
rollback. Secret-bearing bundle construction and parsing run in a bounded,
single-operation process that is destroyed after every operation; the API
receives only target ciphertext and the validated nonsecret pipeline definition.
