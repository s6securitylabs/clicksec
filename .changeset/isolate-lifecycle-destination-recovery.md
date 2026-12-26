---
'@hyperdx/api': patch
'@hyperdx/otel-collector': patch
---

Compile exact per-destination lifecycle delivery pipelines and recover each sink independently from the existing durable raw store. Persist remote acknowledgements per sink, retain raw events until every sink acknowledges, and reject incomplete or ambiguous destination routing. Every compiled gateway lifecycle configuration now requires the upgraded Collector; a not-yet-upgraded gateway rejects it. Upgrade Collectors before deploying this API change. Only existing or hand-written configurations without the route map retain aggregate delivery behavior.
