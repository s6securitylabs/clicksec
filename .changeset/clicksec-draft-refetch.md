---
'@hyperdx/app': patch
---

Stop a background pipeline refetch from discarding unsaved draft edits.

While a draft was idle, any refreshed copy of the selected pipeline re-seeded
the editor from the server, so a name or field typed moments earlier could be
silently lost and the save would go out without it. The draft now follows the
server only while it has no unsaved edits; a genuine concurrent change still
surfaces as the existing version conflict when the edits are saved.
