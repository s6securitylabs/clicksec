---
'@hyperdx/api': patch
---

docker-compose.yml now passes `EXPRESS_SESSION_SECRET` on to the app, and the
API says in its log at every start when it is missing. If your `.env` already
has a value that was not used until now, everyone is signed out once after the
upgrade.
