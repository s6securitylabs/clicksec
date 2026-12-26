# Alert notification windows

Rules on the log table pick logs by the time they arrived, so there the ranges
below are arrival times. For other rules they are times written in the events.
See [Alert rules count logs by when they arrive](alert-arrival-time.md).

Alert execution records retain the full query range. Saved-search and
time-series alerts compare each UTC chart bucket's statistic with the threshold.
A notification for that statistic describes the intersection of its bucket and
the query range, using the query's inclusive start and exclusive end. It does
not describe the whole execution range unless that range contains only that
statistic.

For a custom five-minute schedule evaluating `[18:22, 18:27)`, UTC buckets begin
at 18:20 and 18:25. A count of two in the latter bucket describes
`[18:25, 18:27)`. A statistic in the earlier bucket describes `[18:22, 18:25)`.
The two counts are independent; changing their labels does not combine them or
change threshold or grouping behavior. History sample timestamps remain UTC
bucket identifiers, while history creation and execution ownership retain their
scheduled anchors. Links and template queries receive the same clipped range as
the notified statistic.

Raw SQL Number tiles have an unbucketed aggregate. Their trigger and recovery
notifications describe the full query range. Their existing history timestamp
convention remains unchanged.

`backfilledBuckets` measures additional scheduled intervals covered by the
query, using `ceil(query duration / interval) - 1`, with a minimum of zero. It
does not count chart buckets created by a custom schedule boundary. One anchored
interval split across two UTC buckets therefore records zero backfill; two
scheduled intervals record one. The legacy field name is retained for
compatibility.

The messages are written in
[messages.ts](../../packages/api/src/tasks/checkAlerts/evaluation/messages.ts)
and sent later by a separate task, see
[How an alert sends its messages](alert-messages.md). Scalar ranges are supplied
by [scalar.ts](../../packages/api/src/tasks/checkAlerts/evaluation/scalar.ts).
The backfill measurement is in
[series.ts](../../packages/api/src/tasks/checkAlerts/evaluation/series.ts).

[Notification-window regressions](../../packages/api/src/tasks/checkAlerts/__tests__/notificationWindows.test.ts)
cover the original adverse window, ordinary one-minute and five-minute
alignment, clipped first and last buckets, grouped backfill/recovery, timezone
and millisecond anchors, scalar trigger/recovery, and repeated-window no-ops.
These evaluator fixtures mock query transport and notification rendering.
[Sample-window regressions](../../packages/api/src/tasks/checkAlerts/__tests__/notificationSampleWindows.test.ts)
exercise the real SQL renderer and require inclusive start and exclusive end for
notification sample queries. They are separate from the
[packaged default-scheduler runner](../../scripts/clicksec/default-scheduler-proof.mjs),
which requires real clock ticks, physical collector rows, HTTP acknowledgements,
restart readback and manual/automatic repeated-window no-ops. The runner checks
both custom five-minute trigger/recovery and ordinary one-minute transitions,
joining each notification's range and value to stored findings and physical
rows. A physical event at the exact exclusive end also checks sample-body
exclusion.

This bounded correctness work does not establish arbitrary catchup, crash during
delivery, exactly-once transport, retention, complete cold restore, or full
release acceptance. RC remains INCOMPLETE and the release plan's remaining gates
stay open.
