---
'@hyperdx/api': minor
'@hyperdx/app': patch
---

Queries can read only the data that ClickSec keeps in ClickHouse. A query that
uses a function for other databases, servers, files or web addresses is refused
with a clear message, and so is a packed query. This also holds for tiles, alert
rules, detections, the external API and MCP.

ClickHouse settings that hold SQL, a file or an address as text are refused as
well. ClickSec sets none of them itself. If you added one to a source, for
example `additional_result_filter`, remove it: queries on that source no longer
work until you do.

The installs made with `docker-compose.yml` and `docker-compose.reference.yml`
now give their ClickHouse users only the rights that ClickSec needs, and MongoDB
has a network that only the app joins. Take over both files and the whole folder
`docker/clickhouse/local` together; one `docker compose up -d` is enough, and
stored data stays as it is.

Only if you switched on `CLICKSEC_LAKE_READER_ENABLED` or
`CLICKSEC_REPLAY_WORKER_ENABLED`: these two now sign in to ClickHouse as a user
of their own, `lake`. Before the upgrade, set
`CLICKSEC_LAKE_CLICKHOUSE_PASSWORD` in `.env` to a long random value. Without it
the two stop working, and ClickSec says so when it starts. Both are off unless
you set them.

Only if you added `CLICKSEC_ARCHIVE_WORKER_ENABLED` or managed team provisioning
yourself, and they sign in to ClickHouse as `default`: that user may no longer
make other users. Give them a user of your own first, as
`docs/clicksec/native-archive.md` describes.

Only if you gave ClickHouse a password: `CLICKHOUSE_PASSWORD` and
`CLICKHOUSE_PASSWORD_FILE` go on working for the user `default`, but ClickHouse
does not start with a password that has `&` or `<` in it, so change such a one
first. A user with another name from `CLICKHOUSE_USER` is no longer made; put it
in a file under `/etc/clickhouse-server/users.d`.
