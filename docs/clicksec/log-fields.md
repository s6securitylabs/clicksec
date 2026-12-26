# Fields and levels taken from the text of a log

When a log has JSON in its text, or a map as its body, the collector turns those
fields into log attributes, so that you can search on them. Nested names are
joined with dots in JSON text: `{"http":{"status":200}}` becomes `http.status`.

## The text never replaces a field

Anyone who can get a line into a log can choose what it says. So the text only
**fills gaps**:

- An attribute that the sender or a collector set stays as it is. If the sender
  says `host.name` is `web-1` and the text says `other`, the attribute is
  `web-1`.
- Resource attributes and the service name never come from the text.
- Names that start with `clicksec.` are ours. They are never taken from the
  text, even when the log has no such field.

**Nothing is lost.** The body is stored as it came. If the text has another
value for a field that was already there, you find it in `Body`. We do not store
it a second time under another name. To find such logs:

```sql
SELECT Timestamp, LogAttributes['host.name'] AS host, Body
FROM default.otel_logs
WHERE Timestamp > now() - INTERVAL 1 DAY
  AND JSONExtractString(Body, 'host.name') NOT IN ('', host)
```

A field that **only** the text has does become an attribute, and it is then no
more than what the text claims. For a rule that must be sure of the host, use
`ResourceAttributes['host.name']`: the text cannot change it.

## Where the level comes from

The first of these that applies:

1. The level that the sender set.
2. A level field: `level`, `severity` or `log.level`, from the sender's
   attributes or else from the text.
3. A guess: the first level word in the first 256 characters of the text. If
   there is none, the level is `info`.

Only a guess has the attribute `clicksec.level_guessed` with the value `true`. A
level field in the text counts as stated, not as a guess, because whoever wrote
the log named it as the level.

A guess matches whole words only: alert, crit, critical, emerg, emergency,
fatal, error, err, warn, warning, notice, debug, dbug and trace. So
`user=fatalis` is not fatal, and `no errors found` is not an error. It is still
a guess: `no error found` does become `error`. To leave guesses out of a rule:

```sql
SeverityText = 'error' AND LogAttributes['clicksec.level_guessed'] != 'true'
```

Logs that were stored before this change keep the fields, the level and the
missing mark they had.

## Where this applies

These rules are in `docker/otel-collector/config.yaml`, which is part of the
collector image and of the all-in-one image. Pipelines you build yourself have
their own [parsing steps](PIPELINE-PRESETS.md). Those also only fill gaps, and
they do not guess a level.
