---
'@hyperdx/api': patch
---

Bound pipeline destination retries, timeouts, queue capacity, consumers, and
overflow behavior per remote kind. Expose retrying, terminal send failure, and
proven enqueue loss separately. Phase 7b telemetry remains visibility only:
backlog-changing pipeline mutations return stable `phase8-drain-required`
without changing the pipeline, while creation and queue-preserving edits remain
available.
