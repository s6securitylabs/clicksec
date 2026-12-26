---
'@hyperdx/api': minor
'@hyperdx/app': minor
---

**A continuing problem is announced once, and no longer on every check.** You
get one message when it begins and one when it ends. If ClickSec does not know
that the message arrived, it sends a reminder after one hour and then once a
day, for as long as the problem is there.

Alert checks no longer send anything themselves. A check saves its result and
its messages together, and the task `send-notifications` delivers them. A
channel that is slow or down can no longer delay a check, or stop an alert from
checking.

- An uncertain message is shown on the alert's page and is not sent again. The
  alert goes on. An answer such as 503 counts as uncertain, because some
  receivers give it although they took the message.
- Up to ten groups of an alert have a message of their own at a time. All others
  share one, with a link to the full list. A check that finds more than 1,000
  groups or 4 MB is shortened and says so. Before, it failed.
- If an alert with an open problem is turned off or deleted, or its grouping
  changes, the channels that heard of the problem are told.
- The pages of alerts and detections warn if messages are not being sent. They
  mark each alert whose newest message did not arrive.

**If you start the tasks yourself, `send-notifications` must now run.** Without
it, alerts are checked but no message leaves.

There is nothing to run for the upgrade. Problems that were already announced
are not announced again. Checks held for review stay held until someone decides
about them.

**Before going back to an older release, let the queue run empty.** 0.5.0-dev.20
and older do not send messages that still wait, except dev.19 and dev.20 with
the single-node profile. Such messages leave after the next update, if they are
younger than 24 hours. `docs/clicksec/alert-messages.md` shows how to see that
the queue is empty.
