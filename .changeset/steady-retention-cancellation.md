---
'@hyperdx/api': patch
---

Allow a reasoned owner/admin cancellation of an interrupted hot-retention job after the server observes every original request window expired and drained. Preserve partial progress and atomically record cancellation, the failed run, and storage-fence release; uncertain mutations stay fenced.
