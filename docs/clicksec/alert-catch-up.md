# How alert rules catch up after a stop

Issue #107. It works the same for rules that count logs when they arrive and for
rules that use the time written in them. See
[alert-arrival-time.md](alert-arrival-time.md) for which rules do what.

## What happens

While ClickSec is stopped, no rule is checked. When it runs again, each rule
does two things:

- **It checks the newest logs at once**, and goes on doing so on time.
- **It works through the time it missed**, oldest first, in pieces small enough
  for the search limits. This uses only the time that the normal checks leave.

A stop of up to 10 windows, and at most one hour, is short enough for the next
normal check to take along. A longer one is recorded as a missed period, in the
same database transaction as the first check after it. Each piece moves the
record on together with its findings. If ClickSec stops again halfway, it
carries on from there, and no window is left out or stored twice.

## What you see

- **Messages.** At most two for each rule and missed period. The first match
  sends one at once, which says that it was found late. When the whole period is
  done, a summary gives the number of matches and any time that could not be
  checked. If the rule was already firing after the stop, only the summary is
  sent. If nothing matched, nothing is sent. These messages are separate from
  those about a problem the rule has now: neither ends the other. A silenced
  rule sends none, but a summary still follows a first message.
- **A rule that fires on too few logs** also matches where ClickSec received
  nothing. So its summary says so if no logs at all are stored for the missed
  time. If ClickHouse cannot tell within the search limits, the summary is sent
  without this sentence.
- **The page of the rule.** It shows a missed period until it is done, and how
  far the work is. A time that could not be checked stays on the page for as
  long as the record is kept, 31 days.
- **Findings.** Each piece stores one finding for each group. It covers many
  windows and says how many of them matched, and when the first and the last
  began. These findings never change the present state of the rule. They are on
  the page of the rule only: the list of alerts and the marks in charts leave
  them out. A message about them never holds back one about a problem now.

A rule that changed in the meantime is used as it is now, and its late findings
say so.

## What is not checked

- **Deleted logs.** If ClickHouse has already deleted the logs of a day because
  of their age, that day is recorded as not checked.
- **A window that is too large.** The size of the pieces follows what the last
  search read. If a single window passes a limit, that window is left out.
- **A window whose search fails 10 times in a row** for another reason.

Some time is not a missed period: the time in which a person had switched the
rule off, and the time before the rule was made or its schedule starts.

Agents often send what they kept only after a long stop. A rule by **arrival
time** counts these logs too: at first it leaves out those that arrived more
than an hour after they were written, and counts them when the missed period is
done. A rule by **event time** does not count a log that arrives after its time
was checked.

## When ClickSec is busy

Normal checks come first. A piece starts only when no normal check waits for a
place, and only up to second 55 of the minute, so that the next round starts on
time. Each piece may take as long as any alert search, 10 seconds by default. A
rule that has waited longest goes first, so one large period does not hold up
the others.

If the normal checks need nearly the whole minute, there is no time left. After
five such rounds one piece runs anyway. Catching up then takes longer, but does
not stand still.

`ALERT_CATCH_UP_CONCURRENCY` sets how many pieces may run at the same time, 1 by
default. They count towards `ALERT_SEARCH_MAX_CONCURRENCY`, so a higher number
puts no more load on ClickHouse than the normal checks may.

## Going back to an older release

An older release does not know these records and ignores them. It looks back up
to 50 windows from its newest finding, as it did before. After the next update
the later of both times counts, so nothing that the older release checked is
checked again.
