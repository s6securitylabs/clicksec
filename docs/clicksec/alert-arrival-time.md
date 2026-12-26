# Alert rules pick logs by arrival time

Design for issue #105. It covers rules that count logs from `otel_logs`.

## It changes to arrival time by itself

Rules use arrival time only when the log table has the index
`idx_clicksec_arrival` for all its logs. **The Collector adds it when it starts,
so update the Collector.** There is nothing to set, and you do not add the index
by hand.

1. The Collector adds the index and asks ClickHouse once to fill it for the logs
   that are already stored. That runs in the background while logs arrive.
2. Until it is done, every rule still uses the time written in the log. Its
   query, schedule and messages stay the same, and its page says that the index
   is being built.
3. Then each rule changes at its next check. No window is left out or counted
   twice. See [Changing over, and going back](#changing-over-and-going-back).

A missed period is worked off first. See [After a stop](#after-a-stop).

The app asks ClickHouse at each check whether the index is there. If that
question fails before a rule has changed over, the rule carries on with the time
in the log.

## The problem

A rule looked at each window once and used the time written in the log. A log
that reached the database after its window was checked was stored but never
counted. This is a reliability problem: a network break or a slow sender could
hide a log from every rule.

## The window

A check covers the logs that **arrived** from the end of the last check to the
end of the newest window that closed at least **30 seconds** ago. Windows keep
their usual boundaries, so a five-minute rule still has windows such as 10:00 to
10:05. The next check starts exactly where the last one ended.

The 30 seconds are for logs that are still being written. ClickHouse sets the
arrival time when an insert starts, and the rows can be read only when it ends.
The collector gives up on an insert after 5 seconds and tries again with a new
one, so 30 seconds leaves plenty of room.

Checks start once a minute, at the full minute. The window that ends at 10:05 is
therefore checked at 10:06 instead of 10:05. **Every rule that uses arrival time
alerts one minute later than before.** In return, logs have a full minute to
settle. We also considered moving the window back by 30 seconds and checking at
10:05. That is quicker on average, but a log that arrives in the last 30 seconds
of a six-hour window would wait six more hours, and going back to an older
release would lose 30 seconds of logs.

The check also compares ClickHouse's clock with the window. If ClickHouse is not
at least 10 seconds past the end of the window, the check fails with a message
and is tried again, because it could otherwise miss logs without a word.

### An insert that takes very long

We held inserts inside ClickHouse 26.5.7 for 12 and 70 seconds and closed the
client after 5. Over the native protocol, which the collector uses, ClickHouse
finished the insert anyway. The rows appeared after 14 and 75 seconds, with an
arrival time from the first second. So rows can appear after their window was
checked, and a rule does not count those rows.

The logs themselves are still counted. The collector got no confirmation, so it
sends the same batch again, and that second insert has its own, later arrival
time. The abandoned insert leaves a second copy of each log in the table. That
happened before this change too. If it appears before the check, both copies are
counted.

A large manual `INSERT ... SELECT` that runs for more than the wait is not sent
again, so a rule can miss its rows.

## The arrival time

`__clicksec_ingest_version` holds nanoseconds since 1970. It has a `DEFAULT`
that ClickHouse works out when it stores the row. We tested rows stored before
the column was added: each read gives the present time, and a merge or a
`MATERIALIZE COLUMN` later writes the time of that work into the row.

- While the value is not stored, such a row looks as if it arrived just now.
  Every window ends in the past, so the row is never counted.
- Once a merge has written the value, the row would be counted again, once. The
  migration therefore writes the log's own time as the arrival time of these old
  rows, before a merge normally gets to them.

All data on an install that has run any release with this column for longer than
its retention period already has a stored value.

### Logs brought back from the archive

A replay or restore writes old logs into the table. With the present time as
their arrival time, one replay of a month could set off every rule. Both paths
therefore store an arrival time of 1 nanosecond after 1970, and no window ever
includes it. The logs were counted when they first arrived.

A replay cannot tell whether a log had ever reached the table. A log that comes
back this way for the first time is not counted either. Search for it, or
preview the rule over that period.

When you copy rows by hand, name `__clicksec_ingest_version` in both the column
list and the `SELECT`, or the copies count as new logs.

## The cost

The table is sorted by event time, so a filter on arrival alone reads all of it.
We add a small index, `idx_clicksec_arrival`, that keeps the lowest and highest
arrival time of each block of 8,192 rows. Logs mostly arrive in the order of
their event time, so a check skips nearly every block.

We measured this on a made-up table of 99 million logs over 7 days (3.34 GiB,
ClickHouse 26.5.7), with the limits of the live system: 3,000,000 rows, 512 MiB
and 10 seconds.

| Rule             | By event time        | Hand-written SQL       | By arrival time       |
| ---------------- | -------------------- | ---------------------- | --------------------- |
| Every minute     | 56,163 rows, 10 MiB  | 1,345,873 rows, 20 MiB | 269,036 rows, 38 MiB  |
| Every 5 minutes  | 56,163 rows, 12 MiB  | 1,345,873 rows, 22 MiB | 554,817 rows, 96 MiB  |
| Every 15 minutes | 146,082 rows, 30 MiB | 1,345,873 rows, 40 MiB | 742,886 rows, 149 MiB |
| Every 6 hours    | over the limit       | over the limit         | over the limit (#108) |

**A check by arrival time reads more than one by event time**: about 5 to 10
times as many rows for these short windows. It stays well inside the limits, and
all of these checks took less than 20 ms. An earlier version of this page said
the opposite. Its figures for event time came from a query that the app does not
send: the app also filters by `toStartOfFiveMinutes(Timestamp)`, by which the
table is sorted. Hand-written SQL without that filter reads many more rows, but
not many more bytes.

Without a large block of old logs, an hourly rule reads 1.0 to 1.5 million rows
by arrival time.

A check first looks for **all logs that arrived**, however old they are, as long
as the table still holds them. A log that is already older than the retention
period when it arrives can be deleted before it is checked. The next part says
when old logs are left out.

### When many old logs arrive together

A sender that was cut off for days can send all its old logs at once. After
ClickHouse has merged them into the table, they lie in very many blocks, and the
index cannot skip those. A check that includes 500,000 logs of 1 to 3 days old
passes the row limit. Without the step below, every rule on the table would then
fail at every check, because the next check covers the failed window again. That
would last for up to 50 windows.

So when a check passes the **row or byte limit**, it counts once more and leaves
out the **late logs**: those that arrived more than **one hour after they were
written**. The next check looks for all logs again. This has rules of its own:

- Another error, such as a time-out on a busy server, never shortens a check.
  The check fails, and its window is checked later.
- If the shortened check passes the limit too, its window is read in parts. See
  [windows that are larger than the limit](alert-search-limits.md#windows-that-are-larger-than-the-limit).
- After a change from event time the part that was already counted stays the
  same, so nothing is counted twice.
- Until the late logs are counted, the count can be too low. A rule that fires
  on too **few** logs can then fire, and a rule on too many can stay quiet or
  report that all is well. By event time such logs were never counted at all, so
  this is not worse than before.

The check stores what it left out as `uncheckedLogs` on each of its findings:
`arrivedFrom` and `arrivedTo` (the end is exclusive), and `writtenBefore`. The
finding, the rule's page and the alert message show these times and say that
older logs **may not** have been checked. We do not know yet whether any of them
match the rule. The window just before such a block can show the notice too,
because its check runs after the block arrived. If the index shows that no such
logs arrived, only the length of the range was the problem, and nothing is
stored or shown.

**The late logs are counted afterwards.** This starts five minutes after the
last of them arrived, in the time that the normal checks leave. ClickSec goes
back through the time written in the logs, one slice after the other, and each
slice fits the search limit. At the end it adds the late logs to what each
window counted before. If a window fires now and did not before, the rule gets a
finding and one message. The notice then disappears.

This works for rules that count, add up, or look for the smallest or largest
value. For other rules, such as averages, the notice stays.

The notice can also appear when nothing was left out. A window of one minute
that is checked an hour late reaches the limit without any block of old logs,
and the question what was left out then reaches it too. That is why the text
says "may not".

A log dated before 1970 or after 7 February 2106, from a sender whose clock is
far off, is left out by a shortened check without a notice, because the function
that the table is sorted by cannot hold such times.

The Collector's migration adds the index and asks ClickHouse, once, to build it
for the data already stored. This runs in the background while logs arrive.
`ALTER TABLE otel_logs DROP INDEX idx_clicksec_arrival` undoes it. ClickHouse
refuses that while the build is still running, and its message names the
`KILL MUTATION` command that stops the build first. Until the index is ready a
rule keeps using event time, so no rule fails on the row limit meanwhile.

The Collector's start-up step adds the index, not the app. Without the index
every rule uses event time, and the rule's page says that the log table is not
prepared for arrival time yet. It says something else while the index is being
built. The step asks ClickHouse once, not at every start.

To see whether the index is complete, both the app and the collector ask
ClickHouse how many rows it would read to find logs that arrived before 1. Only
blocks without the index are left in that answer. ClickHouse can also skip whole
parts through its own statistics, which would hide a missing index, so the
question switches that off. We checked this, and that the index lowers the rows
counted against `max_rows_to_read`, on 26.5.7 and 26.8.75.

## Counts, buckets and findings

A count is the number of logs that arrived in the window. A log written at 08:00
that arrives at 10:03 belongs to the window 10:00 to 10:05. It never changes an
earlier finding. Groups, thresholds and "consecutive windows" work on the same
windows.

A finding shows both: when the logs arrived, and the earliest and latest time
written in them. The second pair is read only when a rule fires. Opening a
finding from a case searches the event times, so the late log is in the result.
Such a search covers at most 31 days and always the window itself, so one log
with a badly wrong date cannot hide the others.

An alert message shows sample logs from the same arrival window. A search link
can only select by the time written in the logs, so it opens the time from the
earliest to the latest of them. If that is wider than the window, the message
says so, because the search can then also show logs that other checks counted.

## Which rules change

| Rule                                      | Time used                             |
| ----------------------------------------- | ------------------------------------- |
| Saved search or chart on `otel_logs`      | Arrival                               |
| Hand-written SQL                          | Event time, exactly as before         |
| Metrics, traces, a user's own tables      | Event time                            |
| Source that uses summary tables           | Event time: they hold no arrival time |
| Source that removes repeated events by id | Event time, for now: see below        |
| Correlation rules                         | Event time, until #43 rebuilds them   |

The rule's page says which one applies and why.

**Sources that remove repeated events** are the log sources of managed teams.
They still miss late logs, and this part of #105 stays open. Such a source shows
the newest copy of each event, so a repeat would move the event into a later
window and count it twice. The idea is to count an event by the arrival of its
first copy: select the events in the window through the index, then leave out
those that have a copy that arrived earlier. The second step needs a quick
search by event id, for example a bloom filter index on `__clicksec_event_id`.

**Overlap.** Only hand-written SQL can look back further than the rule repeats.
Those rules keep their query and their schedule. All 23 live rules are dashboard
tiles of this kind or read another table, so none of them changes, fires twice
or goes quiet.

## Hand-written SQL: read less, and catch late logs

A rule on a tile with hand-written SQL keeps its query, so these two changes are
yours to make. Test the tile after each of them.

**Read less.** The log table is sorted by `toStartOfFiveMinutes(Timestamp)`.
Give ClickHouse that condition as well as the usual one on `Timestamp`:

```sql
SELECT
  toStartOfInterval(Timestamp, INTERVAL {intervalSeconds:Int64} second) AS ts,
  count() AS cnt
FROM default.otel_logs
WHERE Timestamp >= fromUnixTimestamp64Milli({startDateMilliseconds:Int64})
  AND Timestamp < fromUnixTimestamp64Milli({endDateMilliseconds:Int64})
  AND toStartOfFiveMinutes(Timestamp) >= toStartOfFiveMinutes(fromUnixTimestamp64Milli({startDateMilliseconds:Int64}))
  AND toStartOfFiveMinutes(Timestamp) <= toStartOfFiveMinutes(fromUnixTimestamp64Milli({endDateMilliseconds:Int64}))
  AND SeverityText = 'error'
GROUP BY ts
ORDER BY ts
```

In a tile you can write the same two lines with macros:

```sql
  AND toStartOfFiveMinutes(Timestamp) >= toStartOfFiveMinutes($__fromTime_ms)
  AND toStartOfFiveMinutes(Timestamp) <= toStartOfFiveMinutes($__toTime_ms)
```

Use both lines. The first one alone saves almost nothing.

The result is the same. On the measured table, one check of a five-minute rule
read 56,163 rows with these two lines and 1,345,873 without them.

**Catch late logs.** Such a rule can look back further than its own window. This
query also counts logs written up to 10 minutes before the window. It puts all
of them into the newest window, because a rule ignores rows for any other time:

```sql
SELECT
  toStartOfInterval(fromUnixTimestamp64Milli({endDateMilliseconds:Int64}) - INTERVAL 1 second, INTERVAL {intervalSeconds:Int64} second) AS ts,
  count() AS cnt
FROM default.otel_logs
WHERE Timestamp >= fromUnixTimestamp64Milli({startDateMilliseconds:Int64}) - INTERVAL 10 minute
  AND Timestamp < fromUnixTimestamp64Milli({endDateMilliseconds:Int64})
  AND toStartOfFiveMinutes(Timestamp) >= toStartOfFiveMinutes(fromUnixTimestamp64Milli({startDateMilliseconds:Int64}) - INTERVAL 10 minute)
  AND toStartOfFiveMinutes(Timestamp) <= toStartOfFiveMinutes(fromUnixTimestamp64Milli({endDateMilliseconds:Int64}))
  AND SeverityText = 'error'
GROUP BY ts
```

On the same table a five-minute rule read 146,082 rows this way. If a check
comes late and covers several windows, the newest window gets the logs of all of
them.

Each log is counted by several checks in a row, so a rule that runs every minute
keeps firing for about 10 minutes after one match. Choose the threshold for the
longer time. A log that is more than 10 minutes late is still missed.

## Changing over, and going back

Each finding records which time its check used. At the first check by arrival,
the last check by event time ended at P and ran at R. That check saw logs dated
before P that had arrived by R. The first new check therefore counts logs that
arrived before its end and are either dated P or later, or arrived at R or
later. Together these leave no gap and no repeat. What remains is a few
milliseconds around R, in which a log may have been on its way into the table. R
comes from the app's clock and the arrival time from ClickHouse's clock, so a
difference between the two clocks counts here as well. This happens once for
each rule.

Every check looks whether the table still has the arrival column and the index.
If someone drops the index, or points the source at a table without the column,
the next check uses event time again and the rule's page gives the reason. That
check starts where the last one ended. It misses logs dated before that moment
that had not arrived yet. It repeats a log only if that log was dated later than
it arrived, because its sender's clock was ahead. If ClickHouse does not answer,
a rule stays on arrival time, and the check fails and is tried again.

Going back needs no step. The old release continues from the end of the last
window, by event time. It misses logs dated before that moment that arrive after
it, just as it does at every window. Only a log from a sender whose clock was
ahead can repeat.

After a return to this release, the change-over above happens again.

## After a stop

A check that runs **late** meets the same limit as a block of old logs. On the
measured table, a window of one minute passes the limit when it is checked an
hour after its end. One late log is enough to give a block of 8,192 rows a wide
range of arrival times, and since the check ran late, many such blocks reach
over its window. Shorter windows alone do not help.

So a missed period is worked off in pieces that leave out late logs from the
start. The late logs of the whole period are counted once, at the end, as above.
Whether a log is late depends only on the log. The pieces can therefore be cut
anywhere, and each log is counted once. See
[how rules catch up](alert-catch-up.md).

**After a stop of more than about an hour, ClickSec always looks for late
logs**, even if none arrived. For a longer piece the index cannot tell them from
the others. Each rule then looks back once to the oldest stored log, in the time
that the normal checks leave. Until that is done, the page of the rule shows the
notice about logs that may not have been checked.

A rule changes from event time to arrival time only when no missed period is
left. Otherwise both ways could count the same late log. Until then its page
gives this as the reason.
