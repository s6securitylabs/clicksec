# How an alert sends its messages

A check of an alert sends nothing itself. It saves its result and its messages
together, and a separate task, `send-notifications`, delivers them. So a channel
that is slow or down never delays a check, and never stops an alert from
checking.

## What you receive

- **One message when a problem begins, and one when it ends.** A problem that
  continues is not sent again on every check. Releases before this one did that.
- **A repeat only if nobody may have heard of it.** If the message did not
  arrive, or ClickSec cannot tell, the next check after one hour sends a
  reminder, and then one a day while the problem stays open. It says since when
  the problem has been open and that the earlier message may not have arrived.
  If one channel took the message, there is no reminder.
- **Short events too.** A problem that is over by the next check, or that began
  and ended within one late check, still gets both messages, in that order.
- **The recovery goes to the channels that got the problem**, or may have got
  it. If a channel surely did not get it, the recovery is not sent there.
- **"No longer checked".** If an alert with an open problem is turned off or
  deleted, or its grouping changes, the same channels are told.

### Many groups

Up to ten groups of an alert have a message of their own at a time. All others
share one message, with the first 20 names and a link to the full list. It gets
one recovery, when its last group has ended.

One check writes at most 11 messages about problems and 11 recoveries, however
many groups there are.

A check that finds more than 1,000 groups, or more than 4 MB, is shortened. It
does not fail. Groups with an open problem are kept first, then the worst ones.
The message and the page of the alert say that the check was shortened.

### After ClickSec was stopped

Matches in the time that was missed get at most two messages of their own. See
[alert-catch-up.md](alert-catch-up.md).

### Silence and suppression rules

Both hold back problems and reminders. If a problem is still there afterwards,
the next check announces it. Recoveries of announced problems are always sent.

## What the page of an alert shows

| Shown          | Meaning                                                                      | Sent again?                |
| -------------- | ---------------------------------------------------------------------------- | -------------------------- |
| **Waiting**    | Not sent yet, or waiting for its next try                                    | Yes                        |
| **Sent**       | The receiver accepted it                                                     | No                         |
| **Not sent**   | The receiver refused it, or could not be reached for 24 hours                | No, but a reminder follows |
| **Uncertain**  | It may have arrived: for example a 5xx answer, or no answer after connecting | No, but a reminder follows |
| **Not needed** | For example a recovery for a channel that never got the problem              | No                         |

- The pages of alerts and detections say **Not delivered** if the newest message
  was not sent, is uncertain, or has been tried and still waits.
- If the receiver cannot be reached, or answers 429, ClickSec tries again after
  1, 5, 15 and 60 minutes and then every hour, for up to 24 hours. Any other
  clear refusal, such as 404, is final.
- **An answer such as 503 is uncertain, and the same message is not sent
  again.** Some receivers answer with an error although they took the message,
  and would then get it many times. The reminder after an hour covers those that
  did not.
- Generic webhooks get an `Idempotency-Key` that is the same on each try.

## Email

Add an email channel under **Team Settings → Integrations → Email**, then choose
it on the alert. You need the permission to manage credentials.

- **Each recipient gets an email of their own** and does not see the others. If
  one address is refused, the others still get theirs. A channel has up to 20
  recipients.
- **Saved addresses are partly hidden**, as `j****@example.com`, also for
  administrators. The user name and password are shown as `****`. All of them
  are stored encrypted.
- **If you change the server, the encryption or the certificate, enter the user
  name and password again.** So a password never goes to a server that it was
  not entered for.
- **Send Test Email** sends one email to each recipient with what is in the form
  at that moment, also before you save.
- **Sent** means that your mail server accepted the email. It does not mean that
  it is in the inbox: look in the spam folder too.
- Emails are plain text.

| Encryption   | Usual port | What it does                                                                             |
| ------------ | ---------- | ---------------------------------------------------------------------------------------- |
| **STARTTLS** | 587        | Starts unencrypted, then must switch to TLS. If the server cannot, nothing is sent       |
| **TLS**      | 465        | Encrypted from the start                                                                 |
| **None**     | 25         | Everything travels unencrypted, and no login is allowed. Only for your own local network |

The certificate of the mail server is always checked.

- If you enter the server by its IP address, or by another name than its
  certificate has, put the name that is on the certificate in **Name on the
  certificate**.
- If the certificate comes from your own authority, paste the certificate of
  that authority in **CA certificate**.

A mail server may be inside your network without any setting. Only the ports 25,
465, 587 and 2525 are allowed, and never the servers of ClickHouse or MongoDB.

What the page of the alert says, besides the states above:

| Answer of the mail server                                                       | Shown as      | Sent again?                |
| ------------------------------------------------------------------------------- | ------------- | -------------------------- |
| Cannot be reached, wrong certificate, login refused, or a refusal for now (4xx) | **Waiting**   | Yes, for up to 24 hours    |
| Refuses the sender, the recipient or the text for good (5xx)                    | **Not sent**  | No, but a reminder follows |
| Connection lost, or no answer, after the login                                  | **Uncertain** | No, but a reminder follows |

External API v2 does not list or change email channels yet. An alert there can
use one by its ID, in the field `webhookId`.

## Webhooks inside your network

ClickSec sends a webhook to a private or reserved address only if you allow it.
List the host name or the exact IP address in `WEBHOOK_HOSTNAME_ALLOWLIST`,
separated by commas, and restart ClickSec:

```env
WEBHOOK_HOSTNAME_ALLOWLIST=chat.home.example,192.0.2.5
```

A host name also allows its subdomains. A name that is not listed is refused if
it leads only to private addresses. The page of the alert then shows the message
as **Not sent**, and the Test button names the setting.

## The sender must run

The images start it. **If you start the tasks yourself, start
`send-notifications` too.** Otherwise checks go on, but no message leaves.

| Setting                               | What the task does                                             |
| ------------------------------------- | -------------------------------------------------------------- |
| Default                               | Looks for messages every two seconds                           |
| `RUN_SCHEDULED_TASKS_EXTERNALLY=true` | Sends what is due and ends, so start it at least once a minute |

Two may run at the same time. They never send the same message together.

If it has been quiet for two minutes, the pages of alerts and detections show a
warning, `/health` says `"notificationSender": "stopped"`, and the alert task
logs an error. Messages that wait are sent when it is back, up to 24 hours after
they were written.

If a sender stops in the middle of a send, that message becomes **uncertain**
unless it surely had not left. Its channel then waits for up to two minutes.
Other channels carry on.

## Upgrading

There is nothing to run, but check one setting first.

- **If a webhook goes to a server inside your network by its name, add that name
  to `WEBHOOK_HOSTNAME_ALLOWLIST` before you upgrade.** Until now only an
  address written in the URL was checked. See
  [Webhooks inside your network](#webhooks-inside-your-network).
- A problem that an older release has already announced is taken over. It is not
  announced again, and it gets its recovery. If more than ten groups were
  announced, they share one recovery.
- If the older release's message failed, the problem is announced again.
- A group with a name of more than 512 characters is also announced once more,
  and its earlier message gets no recovery, because such names are now
  shortened.
- A check that the older release **held for review** stays held, and its alert
  stays paused, until someone decides about it as before. New checks are never
  held because of a message.

## Going back to an older release

Let the queue run empty first. This number must be 0:

```js
db.notificationdeliveries.countDocuments({
  state: { $in: ['queued', 'sending'] },
});
```

Then change the release at once, because the checks go on and may write a new
message at any moment. If a channel is down, the number can stay above 0 for up
to 24 hours.

- **Messages that still wait** are not sent by 0.5.0-dev.20 or older, because
  they cannot open the channels for it. (0.5.0-dev.19 and dev.20 can with
  `CLICKSEC_SUPPORTED_PROFILE=single-node`.)
- **Problems that are still there** are announced again by the older release, on
  every check as it always did. Its checks send their own messages, so new
  problems are announced too.
- **Email channels are not known to releases before this one.** An alert that
  uses one sends nothing there, and a waiting email is not sent. The channel and
  the alert keep their settings, so both work again after the next update.
- **After the next update**, messages younger than 24 hours are sent. Older ones
  are marked **Not sent**. A problem can therefore be announced twice: once by
  the older release and once from the queue.
