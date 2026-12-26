# Alert search budget

This is for developers. For how to choose the values, see
[How much an alert rule may read](../../../../../docs/clicksec/alert-search-limits.md).

Every scheduled alert uses `AlertBudgetClickhouseClient`: saved searches, raw
SQL and builder tiles, logs/traces, metric series and both correlation stages.
The same client bounds metadata queries. Interactive searches, ingestion and
administrative clients are unchanged.

Positive safe integers configure the alert worker (invalid values fail closed):

| Environment variable                | Default     | Meaning                                                               |
| ----------------------------------- | ----------- | --------------------------------------------------------------------- |
| `ALERT_SEARCH_MAX_ROWS`             | `1000000`   | scanned rows per native query, including leaf reads                   |
| `ALERT_SEARCH_MAX_BYTES`            | `536870912` | scanned bytes per native query, including leaf reads                  |
| `ALERT_SEARCH_MAX_SECONDS`          | `10`        | server execution timeout, capped further by a shorter source timeout  |
| `ALERT_SEARCH_MAX_THREADS`          | `2`         | native execution/final merge threads per query                        |
| `ALERT_SEARCH_MAX_CONCURRENCY`      | `4`         | simultaneous native queries in one alert worker                       |
| `ALERT_CATCH_UP_CONCURRENCY`        | `1`         | how many of these queries may work on missed periods at once          |
| `ALERT_SEARCH_MAX_USER_CONCURRENCY` | not set     | optional ClickHouse limit on all queries by the alert user; see below |

The default concurrency admits four two-thread queries on the observed eight-CPU
installation instead of the previous sixteen simultaneous evaluations. It is an
explicitly configurable conservative starting point, not an unlimited retry
queue or a universal sizing claim. `--concurrency` can reduce evaluation overlap
but cannot raise this ceiling. Split metric series share native admission.

Each worker holds itself to its own limit. It used to send the same number to
ClickHouse as `max_concurrent_queries_for_user`, but ClickHouse counts every
query that user is running, including dashboards, searches and ingestion that
sign in as the same user. Four checks plus one open dashboard was enough to get
a check refused (code 202). The setting is now sent only when
`ALERT_SEARCH_MAX_USER_CONCURRENCY` is set. Set it only if alerts have a
ClickHouse user of their own; it then also caps several workers together.
Without it, two workers can run up to eight checks at once between them.

Rows/bytes are ClickHouse scan limits checked by the engine at blocks, not an
exact byte-level metering service. Execution timeout is likewise engine-checked,
not hard real-time preemption of every function. The client request deadline is
at most the server budget plus one second; server limits remain in force after a
disconnect. No settings profile or global ingestion/admin cap is installed.

Request-level resource settings cannot raise limits. SQL SETTINGS clauses at any
nesting depth admit only the builder's short-circuit evaluation literal and
exact read asterisk-inclusion booleans. Other SQL settings (including otherwise
benign settings) fail closed instead of being rewritten. This deliberately
restricts Source query settings for alerts; remove unsupported overrides rather
than silently running an unbounded query. READONLY errors never retry without
caps. Every overflow mode throws; buffered native responses prevent partially
streamed results from being evaluated as healthy.

Budget failures use the existing error evaluation path: ERROR evidence is
upserted per rule/window, prior OK/firing state is preserved, no zero/recovery
result is manufactured and no detection notification is sent. Existing bounded
error metrics provide low-cardinality operational signals. Repeated failures in
one window update the same evidence row. Deploy only after representative
existing rules pass the selected budget; optimize expensive rules rather than
disabling their limits.
