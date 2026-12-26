# Logs with a time far from now

An import of last year's logs, or a device with a broken clock, sends logs whose
times lie far from today. The log table is split by day, and ClickHouse refuses
an insert that covers more than 100 days. The collector used to send such a
batch again for ever, and new logs waited behind it.

Now the collector looks at the time of each log before it puts the log in a
queue. A log more than **90 days old** or more than **2 days ahead** is set
aside in its own table, `otel_logs_set_aside`, through its own queue. A log
without a time is judged by the time it was observed.

| Setting on the collector       | Default | Meaning                            |
| ------------------------------ | ------- | ---------------------------------- |
| `CLICKSEC_LOGS_MAX_DAYS_BACK`  | 90      | Older logs are set aside           |
| `CLICKSEC_LOGS_MAX_DAYS_AHEAD` | 2       | Logs further in the future also go |

Use whole numbers, and keep the two together below 900. One insert into the log
table may cover 1,000 days. That limit counts for the collector's inserts only,
not for the whole server.

## What you see

Search shows one warning a minute for each source, from the service
`clicksec-collector`: how many logs, their first and last day, and where they
are. It comes one to three minutes after the logs.

**Alert rules do not see logs that were set aside.** Neither does an ordinary
search. To look at them:

```sql
SELECT ServiceName, count(), min(Timestamp), max(Timestamp)
FROM default.otel_logs_set_aside
GROUP BY ServiceName
```

## How long they stay

They go after the same number of days as other logs, counted from the day they
**arrived**. The table has a limit of 2 GiB, so that a broken clock cannot fill
the disk. Past that limit only the source and time of a log are kept. Its text
is gone, and the warning says how many logs that happened to.

A time before 1900 cannot be stored. Such a log is stored under 1970, and the
time it came with is in the field `clicksec.original_time_unix_nano`.

## Taking logs back

First check how long the log table keeps its logs. **It counts from the time in
the log**, so if it keeps 30 days, a log from last year is deleted again soon
after you take it back. Then run this, with your own days:

```sql
INSERT INTO default.otel_logs
  (Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber,
   ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl,
   ScopeName, ScopeVersion, ScopeAttributes, LogAttributes, EventName,
   __clicksec_ingest_version)
SELECT
   Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber,
   ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl,
   ScopeName, ScopeVersion, ScopeAttributes, LogAttributes, EventName,
   __clicksec_ingest_version
FROM default.otel_logs_set_aside
WHERE Timestamp >= '2025-11-01' AND Timestamp < '2026-02-01'
  AND LogAttributes['clicksec.not_kept'] != 'true'
  AND (Timestamp, __clicksec_content_hash) NOT IN (
    SELECT Timestamp, __clicksec_content_hash FROM default.otel_logs
    WHERE Timestamp >= '2025-11-01' AND Timestamp < '2026-02-01')
SETTINGS max_partitions_per_insert_block = 1000
```

Running it twice does no harm: logs that are already there are skipped. The time
of arrival stays as it was.

If the inbox for security events (#33) is turned on, take logs back into
`logs_in` instead, so that they are sorted like new ones. This has not been
tested, because that table is not in this release.

## What this does not cover

- If ClickHouse refuses logs for another reason, such as a missing column, the
  collector keeps trying. The logs stay in its queue until someone repairs it.
- Traces, metrics and session logs are not set aside. They have the higher limit
  of 1,000 days for one insert.
- Collectors with managed storage of a team, and collectors that create the
  tables themselves (`HYPERDX_OTEL_EXPORTER_CREATE_LEGACY_SCHEMA=true`), do not
  get these views.
