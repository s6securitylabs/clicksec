---
"@hyperdx/otel-collector": minor
---

The text of a log can no longer change fields that were already set. JSON in the
text still becomes attributes, but only where there was no attribute with that
name, and it can never set a name that starts with `clicksec.`. The value from
the text is still in the body.

The level is now guessed from whole words only, so `user=fatalis` is no longer
fatal and `no errors found` is no longer an error. A log with a guessed level
has the attribute `clicksec.level_guessed` with the value `true`.

Check your own rules, searches and dashboards for two things:

- They may use a field that the sender sets and that the text has too, such as
  `host.name`, `user` or `level`. They now see the sender's value. If you want
  the one from the text, read it from the body.
- They may count on a level guessed from a longer word, such as ERRORS,
  ALERTING, NOTICED, DEBUGGING or TRACED. Those logs are now `info`. WARNING,
  CRITICAL and EMERGENCY still count.

Logs that are already stored do not change. You need the new collector image, or
the new all-in-one image; updating only the app does not bring this.
