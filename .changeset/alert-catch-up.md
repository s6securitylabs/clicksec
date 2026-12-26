---
'@hyperdx/api': patch
'@hyperdx/app': patch
---

Alert rules now check the whole time in which no checks ran, for example because
ClickSec was stopped. The newest logs are still checked every minute, and the
missed time is worked through beside that in small pieces, oldest first. You get
one message about the first match, and one when the missed time is done. The
page of the rule shows how far it is, and which time could not be checked.

Before, a rule looked back once, up to 50 windows, and never checked the rest.
If that one search was too large, it failed again every minute.
