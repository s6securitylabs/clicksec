---
'@hyperdx/api': minor
'@hyperdx/app': patch
'@hyperdx/common-utils': patch
---

Webhook addresses, header values and query values are now encrypted in MongoDB,
with the key that already protects connection passwords. Each webhook becomes a
notification channel with the same ID, so alerts need no change.

- Existing webhooks are converted when the server starts. The plain values are
  removed only after the encrypted copy has been read back and compared.
- If the encryption key is missing, saving a webhook is refused with an
  explanation. Webhooks that are not converted yet are left as they are, and the
  server still starts.
- Two people can no longer overwrite each other's change to a webhook.
- External API v2 now returns the body of an incident.io webhook, so reading one
  and saving it back no longer clears it.
- **Backups made before this release still hold the addresses in plain text**,
  and so does MongoDB's own change log until it rolls over. Protect or delete
  them.
- **Before going back to an older release**, stop ClickSec and run
  `node packages/api/build/storage/channels/restoreWebhooks.js --apply` from
  this one. Older releases cannot read encrypted webhooks. See
  `docs/clicksec/notification-channels.md`.
