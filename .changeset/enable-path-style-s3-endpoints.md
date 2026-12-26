---
'@hyperdx/api': patch
---

Use path-style S3 requests for custom ClickSec endpoints. This lets the Collector deliver to S3-compatible stores whose bucket names do not have wildcard DNS or TLS certificates, while keeping HTTPS and the persistent queue enabled.
