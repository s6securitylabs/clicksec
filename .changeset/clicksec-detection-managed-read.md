---
'@hyperdx/api': patch
---

Use the opt-in server-owned ClickSec read binding for live detection previews.
Managed previews use the team's restricted storage credential and database;
unverified Sources and binding/query failures report unavailable rather than
fabricating zero matches. Generic deployments retain existing credentials.
