---
'@hyperdx/api': minor
---

Keep webhook addresses secret. Anyone who has a Slack or webhook address can
post to it, so it is now treated like a password.

**Changed for API clients:** external API v2 no longer returns the full webhook
`url`. It returns the origin followed by `/****`, for example
`https://hooks.slack.com/****`. A client that needs the full address must keep
its own copy. The MCP webhook tools now return the same masked form.

A client can read a webhook and save it again without losing anything: sending
the masked `url` back keeps the stored address, headers and query parameters. A
new address still clears stored headers and query parameters that are not sent
again. A masked value that does not match a stored one is refused with a 400.
The internal API now follows the same rule.

Failed deliveries no longer write the address, headers, query parameters or the
receiver's reply to logs or traces. The log gives the webhook's ID, its service
and a result code such as `HTTP_404`, `ECONNREFUSED` or `TIMEOUT`.
