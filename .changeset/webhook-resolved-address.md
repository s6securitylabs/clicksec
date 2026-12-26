---
'@hyperdx/api': minor
'@hyperdx/app': patch
---

**Read before you upgrade: a webhook whose name leads to a private address, such
as a chat server in your own network, is now refused.** To allow it, add its
host name to `WEBHOOK_HOSTNAME_ALLOWLIST` (comma-separated) and restart
ClickSec. Until then the alert's page shows its messages as **Not sent**, and
the Test button names the setting.
