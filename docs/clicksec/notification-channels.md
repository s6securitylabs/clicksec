# Notification channels

A webhook is stored as a **notification channel** in the MongoDB collection
`notificationchannels`. Its address, header values and query values are
encrypted with the key that ClickSec also uses for connection passwords, in
`/var/lib/clicksec/keystore`. The record itself holds only what may be shown:
the name, the description, the body template, the names of the headers and query
parameters, and the address as `https://example.com/****`.

An **email channel** is stored in the same way. Its user name, password and
recipients are encrypted. The record shows the mail server, the sender and each
recipient as `j****@example.com`. How to use one is in
[alert-messages.md](alert-messages.md#email).

Apprise has a place in the record but cannot be added yet.

**Back up the key store together with MongoDB.** Without the key, nobody can
read the addresses again.

## Upgrading from plain-text webhooks

Earlier releases stored webhooks in plain text, in the collection `webhooks`.
This release converts them when the API server starts. There is nothing to run.

- Each webhook keeps its ID, so alerts need no change.
- The plain values are removed only after the encrypted copy has been read back
  and compared. The old record stays, with only its name, service, team and
  dates and the time it was converted.
- It can stop at any point and is finished at the next start. Several servers
  may start at once.
- A webhook that has not been converted yet can still be used, edited and
  deleted. Editing it converts it.
- **Mount the key store before the first start.** If the folder is empty,
  ClickSec makes a new key. A key that is not on a volume is lost with the
  container.
- If a webhook cannot be converted, the server starts anyway. The webhook keeps
  working, **in plain text**, and the log says
  `Could not encrypt a stored webhook. It was left as it is, in plain text`,
  with its ID and a reason:

  | Reason            | What to do                                                         |
  | ----------------- | ------------------------------------------------------------------ |
  | `KEY_UNAVAILABLE` | Restore the key store, then restart                                |
  | `NAME_IN_USE`     | Rename one of the two webhooks that have the same service and name |
  | `TOO_LARGE`       | Shorten its headers or query values to 240 KB in total             |

To check the result, count what is left in plain text. This must print 0:

```js
db.webhooks.countDocuments({
  $or: [
    { url: { $exists: true } },
    { headers: { $exists: true } },
    { queryParams: { $exists: true } },
  ],
});
```

### Older copies still hold the addresses

The conversion cannot reach copies that were made before it:

- **Backups** from before the upgrade hold every address in plain text. Protect
  them as you would the addresses, and delete them when you no longer need them.
- **MongoDB's own change log** (`local.oplog.rs`) keeps the old records until
  newer changes push them out. On a quiet server that can take long. MongoDB may
  also leave old bytes in its data files until it uses the space again.

If someone else may have read such a copy, replace the address at Slack,
incident.io or the receiver, and enter the new one in ClickSec.

## If the key is missing

- Saving a webhook is refused with an explanation, and nothing is stored.
- Webhooks are still listed, but alerts cannot send to them. The alert shows a
  webhook error, and the log has the result code `SECRET_UNREADABLE`.
- Restore the key store and restart. If the key is lost for good, open each
  webhook and enter its address and all header and query values again.

A server running from source without the `age` program, such as `yarn dev`, has
no key and therefore cannot save webhooks. The same is true of connection
passwords.

## Going back to an older release

Earlier releases cannot read channels: they would show webhooks without an
address, and alerts could not send. Before you start one, put the plain values
back with **this** release's image:

1. Stop ClickSec. Leave MongoDB running.
2. Take a backup of MongoDB and the key store.
3. Run the script in a one-off container of this release, as the user `node`,
   with the usual `MONGO_URI` and the key store mounted. It only counts at
   first:

   ```sh
   node /app/packages/api/build/storage/channels/restoreWebhooks.js
   ```

4. Run it again with `--apply`. It decrypts every webhook before it changes
   anything. The channels are removed only after all plain copies have been
   compared. If it stops half-way, run it again.
5. Start the older release. Do not start this one in between, because it would
   encrypt the webhooks again.

Email channels stay as they are. An older release does not show or use them.

The addresses of webhooks are then in plain text again. The next upgrade
converts them.

If an older release was started without the script and someone entered an
address there, this release uses what they entered at once, and encrypts it at
its next start. If the webhook was edited in both releases, the later edit
counts.

## Two people editing at once

Each save raises the version of the webhook. The web page sends the version that
was opened, so the second of two people gets an error and must reload. The API
takes the version as an optional `revision` in `PUT /webhooks/:id`. External API
v2 and MCP have no such field: there, two requests at the same moment cannot mix
their values, but a later one replaces an earlier one.
