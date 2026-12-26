---
'@hyperdx/api': patch
---

Stop the first pipeline preview on a cold runner from failing as a Collector
error.

The preview runner checked the pinned Collector's version before every job
with a fixed 2 second limit. On a freshly started, CPU-contended runner the
binary can take several seconds to answer, so the first preview failed with
"Collector exited unsuccessfully". The runner now verifies the version once
at startup (which also loads the binary), remembers only a successful check,
bounds any check a job waits for by that job's own deadline, and reports a
check that runs out of time as a timeout. Every failed preview job also writes
one sanitized diagnostic line naming the stage that failed.
