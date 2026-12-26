---
'@hyperdx/api': minor
'@hyperdx/otel-collector': minor
---

Every new installation gets passwords and keys of its own.
`scripts/deploy/make_settings.py` makes them, and ClickSec does not start a new
installation without them. Existing installations keep working and get a
warning. Before you upgrade one, run the command with `--existing`, as described
under "Passwords and keys" in `docs/operations.md`: it keeps the keys you use
now, makes the password of the ClickHouse user `lake` if you need one, and says
so if ClickHouse cannot start with a password you chose. The ClickHouse users
`api` and `worker`, with public passwords, are gone.
