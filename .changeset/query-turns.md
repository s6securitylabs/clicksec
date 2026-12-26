---
'@hyperdx/api': minor
'@hyperdx/app': minor
'@hyperdx/common-utils': minor
---

The queries of one person can no longer take all places in ClickHouse. A person
can run 16 queries at once and all people together 60. More queries wait for
their turn, and free places go round the people, so alerts, Collectors and other
people keep working.

Every query of a person now has a time limit. It is 5 minutes when nothing else
is set, and a query, source or team can ask for up to one hour. **A team that
set its query timeout to 0 ("unlimited") now has one hour.** A higher team
timeout that is already set stays as it is. A query cannot lift its limits for
time and memory, and cannot use the settings `format_schema` and `profile`.

All limits can be changed; see "Limits on queries" in `docs/operations.md`.
