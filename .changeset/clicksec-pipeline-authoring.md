---
'@hyperdx/common-utils': minor
'@hyperdx/app': minor
'@hyperdx/api': patch
---

Complete ClickSec pipeline authoring in the operator UI.

Sources, processors, routes and typed destinations can now all be created,
edited, removed and (where order carries meaning) reordered without discarding
untouched configuration. Source-specific typed fields are exposed for every
supported kind, source kinds with a runtime prerequisite state it inline, and
destinations gain typed authoring with signals, endpoints and managed secret
references selected by name only.

Structural pipeline validation moves into `@hyperdx/common-utils` so the API
and the authoring UI share one implementation; the API's messages and
behaviour are unchanged. The UI renders those rules inline with the offending
field and a recovery action, plus warnings for definitions that save cleanly
but silently collect or deliver nothing.

Preview failures are classified into actionable states rather than a raw error
code, and preview discloses when the draft has unsaved changes, because it
compiles the saved definition server-side.
