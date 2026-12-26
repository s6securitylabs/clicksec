---
'@hyperdx/api': patch
'@hyperdx/app': patch
---

Close out detection-governance residuals found by independent verification:
duplicate enabled suppression rules and rollbacks referencing a deleted
webhook, saved search or dashboard now return 409 instead of a 500; deleting a
detection also deletes its suppression rules; a no-op detection save no longer
advances the version with no history row behind it; and the case page renders
loading and error states instead of an indefinite blank.
