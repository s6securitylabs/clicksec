---
'@hyperdx/api': patch
---

Store new nonempty Connection passwords through the shared encrypted secret
store, bind their references to team and credential revision, resolve runtime
credentials and redact private fields from serialized Connection documents.
Preserve legacy reads and empty-password update semantics; retain encrypted
orphans on failed or unknown pointer changes.
