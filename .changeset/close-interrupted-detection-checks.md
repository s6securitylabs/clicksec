---
"@hyperdx/api": patch
---

Close a detection check that stopped before it recorded a result, for example because ClickSec restarted. Its record used to stay unfinished and was never removed. It is now marked as failed, with the reason, and expires like other finished checks. The same window can still be evaluated again. Checks that may have sent a notification are still held for review.
