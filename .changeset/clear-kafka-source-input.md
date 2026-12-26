---
'@hyperdx/api': patch
'@hyperdx/app': patch
---

Add typed Kafka log decoding, initial-offset and managed TLS settings to
pipeline authoring. Keep broker trust separate from client identity and
acknowledge consumer offsets only after successful downstream admission.
