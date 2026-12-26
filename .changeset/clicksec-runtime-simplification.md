---
'@hyperdx/otel-collector': patch
'@hyperdx/app': patch
---

Remove the unused standalone Goose executable and replace Gomplate with a small
supervisor configuration serializer in both Collector and all-in-one images.
Preserve literal auth, TLS, identity, and custom configuration values, and keep
standalone custom configuration paths as single arguments. The embedded Goose
migration library and existing migration workflow remain supported.
