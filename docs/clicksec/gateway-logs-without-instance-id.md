# Gateway logs that have no `service.instance.id`

Decided 24 December 2026 (#77).

**A gateway log pipeline accepts them.** It identifies such a log by its whole
content instead of by the sender's name.

## The problem

A gateway pipeline that receives only OTLP uses the `clicksec_lifecycle`
connector. It gives every log an identity before saving it, and that identity
used to require `service.instance.id`. The field is optional in OpenTelemetry
and many senders leave it out. The connector answered them with `503`, which
means "try again later", so they would send the same logs for ever and none
would arrive. One such log also stopped the rest of its batch.

## How a log is identified

| The log has                                                                                        | Identity                                                                                                                              |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `service.instance.id` as non-empty text, on the record or, if the record has none, on the resource | Unchanged. The `clicksec.event-id.v1` vector and every stored identity stay the same                                                  |
| No `service.instance.id`, or one that is empty or not text                                         | Team, pipeline and the complete log: resource, scope, record, times, severity, flags and schema URLs. Attribute order does not matter |

Both use the version `clicksec.event-id.v1`, so search, archive and replay need
no change. The second form has an empty "absent" marker where the sender's name
would be, so the two can never be confused. We do not invent a
`service.instance.id`.

## Reserved fields a sender sets itself

Names such as `clicksec.team_id` belong to ClickSec. The connector always set
the right values on the record, but it passed on a sender's own values if they
were on the resource or scope. So a log could arrive naming another team there.
They are now removed from the delivered log. Identities do not change.

## What this means in practice

- **Data loss.** These logs are now saved and delivered.
- **Two senders mistaken for one.** Logs that differ in any field stay separate,
  including `host.name`, the time or the message. Two logs that are the same in
  every field, to the nanosecond, count as one, because nothing tells them
  apart. This matters most for senders that set neither a time nor anything that
  names the host: repeated lines from them can be counted once. Setting
  `service.instance.id`, or at least `host.name` and a time, avoids it.
- **Repeated delivery.** A retry has the same identity. If the first copy is
  still waiting, nothing is added. If it was already delivered, it is sent again
  and managed ClickSec log sources show it once. Other destinations may show it
  twice, as they do for logs that name their sender.
- **One bad log in a batch.** A few logs can never be saved: those with the same
  attribute key twice, and those that name their sender but contain a number
  that is not finite. Only those logs are refused. The rest of the batch is
  saved, the sender gets `400` (gRPC `InvalidArgument`), which means "do not
  retry", and the collector logs a warning with the counts. A refused log is
  lost unless the sender keeps it.
- **Faults that pass.** Full storage or a full queue still gives `503`, so the
  sender retries the whole batch.

## Alternatives we did not choose

- **Refuse with `400`.** The sender would stop retrying, but every log would be
  lost.
- **Give each log a random identity.** Every retry would become a new log.
- **Use the sender's network address.** It changes behind proxies and between
  retries, and one address can hide many senders.
- **Add a new identity version.** Search, archive and replay would all need to
  learn it before a collector could use it.

## Upgrading and going back

The collector image must be replaced for this to take effect. Saved state keeps
its format, so an older collector can still open it. If an older collector
delivers a log that a newer one saved without a sender name, the log arrives
with its identity but without the version, and search treats it as an ordinary
log.

The identity depends on how the pinned OpenTelemetry library writes a log. The
Go test `TestNamelessLogIdentityMatchesPublishedVector` fails if a library
update changes that. Retries that span such an update would be stored twice.
