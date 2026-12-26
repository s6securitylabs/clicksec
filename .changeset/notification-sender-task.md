---
'@hyperdx/api': minor
---

Messages are sent apart from the alert checks. A new task, `send-notifications`,
looks for waiting messages every two seconds and sends up to eight at once, one
for each channel, so a channel that does not answer cannot delay the others.

Both images start the task beside the alert task, as soon as the API answers and
after one minute at the latest, so that it does not slow down the start. **If
you start the tasks yourself, start this one too.** With
`RUN_SCHEDULED_TASKS_EXTERNALLY=true` it sends what is due and ends, like the
other tasks. Two may run at the same time.

`/health` has a new field, `notificationSender`: `running`, `stopped`, or
`unknown` if the database does not answer. The alert task also logs an error
when the sender has been quiet for two minutes.

The Test button of a webhook now tries once. Before, it could send up to three
messages to a receiver that answered with an error.
