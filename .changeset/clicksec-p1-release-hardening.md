---
'@hyperdx/app': patch
'@hyperdx/api': patch
'@hyperdx/otel-collector': patch
---

Harden the ClickSec reference release: reject credentialless OpAMP agents in
managed deployments while preserving local env-key mode, label application,
preview, and Collector images with a shared release revision/version, add a
checksum-verified portable image bundle, update the Node 22 runtime to the
current security release, update Next.js to the patched 16.3 line, and make
parallel/offline image builds deterministic. Patch the production OpenSSL
libraries and exclude package managers, build binaries, and dependency test
fixtures from the application and preview runtime images. Preserve complete
recovery when authenticated preview uses a runtime-owned mode-0400 secret, using
an image already carried in the release bundle for isolated backup copies.
Replace the critical-bearing reference dependencies with release-labeled images
built from MongoDB 8.0.30, ClickHouse 26.8.2.7, and RustFS rc.5, including the
fixed Alpine OpenSSL and curl packages required by the exact upstream images.
Remove MongoDB's unused database-tools package set from the server runtime and
replace its bundled YAML parser with the patched 3.15.2 release. Refresh
compatible application and preview runtime dependency resolutions so the release
no longer carries the vulnerable rc8 versions of brace-expansion, browserslist,
fast-uri, js-yaml, lodash, nanoid, path-to-regexp, protobufjs,
systeminformation, or validator. Update the compatible Express rate-limit,
SOCKS, Swagger generator, and Webpack minifier dependency chains so release
images no longer carry the vulnerable ip-address, minimatch, or
serialize-javascript runtime copies found in rc9. Rebuild the pinned age v1.3.2
tools from their exact upstream revision with Go 1.27 and x/crypto 0.56.0,
running the upstream tests during image creation, so encrypted pipeline bundles
no longer depend on vulnerable prebuilt binaries.
