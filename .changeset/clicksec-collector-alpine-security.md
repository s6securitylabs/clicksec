---
'@hyperdx/otel-collector': patch
---

Pin patched OpenSSL, musl, and CA certificate packages in the standalone
Collector image while retaining the Alpine 3.23 base. Add a regression that
checks the installed security versions in an immutable built image.

Phase 8 supply-chain admission remains blocked on executable vulnerabilities,
runtime redistribution notices, and independent verification.
