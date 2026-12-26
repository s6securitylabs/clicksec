# How much an alert rule may read

Every alert rule searches ClickHouse again and again. Limits keep one expensive
rule from slowing down the searches of people and the storing of new logs. If a
search passes a limit, ClickHouse stops it and that check fails. ClickSec shows
the error on the page of the rule and never takes a failed check for "nothing
found".

## The settings

Set these on the **app** container and start it again. The Compose files do not
pass them on by themselves, so add them under `environment` of the service `app`
in a Compose override file.

| Setting                        | Default               | What it limits                                                 |
| ------------------------------ | --------------------- | -------------------------------------------------------------- |
| `ALERT_SEARCH_MAX_ROWS`        | `1000000`             | Rows that one search may read                                  |
| `ALERT_SEARCH_MAX_BYTES`       | `536870912` (512 MiB) | Data that one search may read, uncompressed                    |
| `ALERT_SEARCH_MAX_SECONDS`     | `10`                  | Time for one search                                            |
| `ALERT_SEARCH_MAX_THREADS`     | `2`                   | Processor threads that one search may use                      |
| `ALERT_SEARCH_MAX_CONCURRENCY` | `4`                   | Alert searches at the same time                                |
| `ALERT_CATCH_UP_CONCURRENCY`   | `1`                   | How many of those may [work on missed time](alert-catch-up.md) |

Use whole numbers above zero. With any other value no rule is checked.

`ALERT_SEARCH_MAX_USER_CONCURRENCY` is not set by default. Leave it that way,
unless alerts sign in to ClickHouse as a user of their own. ClickHouse counts
all searches of that user, so an open dashboard could otherwise stop the alerts.

No setting here limits memory. That limit belongs to the ClickHouse user
(`max_memory_usage`).

## Choose the row limit

A rule on a filter that no index helps with reads **every log of its window**.
So the longest window of such a rule decides.

1. Find your busiest hour of the last week:

   ```sql
   SELECT toStartOfHour(Timestamp) AS hour, count() AS logs
   FROM otel_logs
   WHERE Timestamp >= now() - INTERVAL 7 DAY AND Timestamp < now()
   GROUP BY hour ORDER BY logs DESC LIMIT 1
   ```

2. Multiply it by the hours in the longest window that you want one search to
   read, and add a quarter for growth. With 500,000 logs in the busiest hour and
   windows of up to one hour, that is 625,000 rows, and the default is enough.
   With windows of four hours it is 2,500,000.

A rule for several matching windows in a row reads all of those windows. A table
that also holds other data for the same time costs more than this count.

You do not need a limit that fits your very longest window. See below.

## Choose the other limits

First look at what the alerts really read. This shows the largest searches of
the last day, and which of them failed:

```sql
SELECT
  normalized_query_hash AS search,
  count() AS times,
  max(read_rows) AS most_rows,
  formatReadableSize(max(read_bytes)) AS most_data,
  max(query_duration_ms) AS longest_ms,
  formatReadableSize(max(memory_usage)) AS most_memory,
  countIf(exception_code = 158) AS too_many_rows,
  countIf(exception_code = 307) AS too_much_data,
  countIf(exception_code = 159) AS too_slow
FROM system.query_log
WHERE event_time >= now() - INTERVAL 1 DAY
  AND type != 'QueryStart'
  AND Settings['max_rows_to_read_leaf'] != ''
GROUP BY search
ORDER BY most_rows DESC
LIMIT 20
```

- **Data.** Raise it together with the rows. How much a row costs depends on the
  columns that the rule reads: a filter on the text of the log reads far more
  than one on the service name. If `too_much_data` is not zero while
  `too_many_rows` is, this is the limit to raise.
- **Seconds.** Keep it well below a minute. The rules are checked every minute,
  and a slow search takes the place of others. If searches are too slow, look
  for a narrower filter first.
- **Threads and searches at the same time.** Together they say how many
  processor threads alerts can use: 4 searches with 2 threads are 8. Keep that
  number at or below the processors of the ClickHouse server, and lower it if
  people notice the alerts in their own searches.
  The small questions about a table, such as which columns it has, count too.
  When all places are taken, a search waits for one, for about as long as a
  search may take. Only then does the check of that rule fail.
- **Memory.** All searches at the same time together need `most_memory` times
  `ALERT_SEARCH_MAX_CONCURRENCY` in the worst case. That must fit beside
  everything else that ClickHouse does.

Change one limit at a time, and run the query again a day later. Keep the
largest search below about 80% of the limit.

## Windows that are larger than the limit

If a window holds more logs than one search may read, ClickSec reads it in
parts, one after the other, and adds them up. The rule still fires once, on the
whole window. All parts together may take 30 seconds.

This works for rules that **count, add up, or look for the smallest or largest
value**, with a filter or a chart. It does not work for:

- averages, percentiles and counts of different values, because they cannot be
  put together from parts;
- charts that show a ratio, or that have a limit or a condition on the result;
- the smallest or largest value with a condition of its own;
- SQL written by hand;
- rules on metrics, and rules that connect several events;
- five minutes that alone hold more than the limit.

Such a rule needs a narrower filter, a shorter interval or a higher limit.

## What you see

- **When you save a rule**, ClickSec estimates how much one check reads. From
  80% of the row limit it warns you, and says whether the window will be read in
  parts or the check will probably fail. The estimate is about the newest whole
  window. At night a rule can look cheap that is not during the day.
- **On the page of a rule** there is a notice once three checks in a row have
  failed, with the time of the last check that worked. When checks work again,
  the time in between is checked afterwards.
