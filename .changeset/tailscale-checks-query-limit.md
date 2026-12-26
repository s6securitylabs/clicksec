---
'@hyperdx/api': patch
---

Stop alert checks being refused when other queries run at the same time. The
alert worker still runs at most four checks at once, but no longer asks
ClickHouse to apply that limit to every query its user is running. Set
`ALERT_SEARCH_MAX_USER_CONCURRENCY` to keep a server-side limit for a ClickHouse
user that only alerts use.
