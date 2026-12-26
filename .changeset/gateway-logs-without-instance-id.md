---
'@hyperdx/otel-collector': patch
---

Accept gateway logs that have no `service.instance.id`. They were refused with a
503, so senders retried them for ever. A log that can never be saved is now
refused on its own with a 400, and the rest of its batch is kept. Reserved
`clicksec.*` fields that a sender puts on the resource or scope no longer reach
the destination.
