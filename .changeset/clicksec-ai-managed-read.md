---
'@hyperdx/api': patch
---

Use the opt-in server-owned ClickSec read binding for AI assistant metadata.
Managed reads use only the team's restricted storage credential and database;
missing bindings and unverified Sources fail closed before model requests.
This bounded reader change does not migrate history or change reference ingress.
