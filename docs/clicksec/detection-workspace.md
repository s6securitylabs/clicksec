# Detection workspace and execution semantics

The Detections workspace retains upstream search, dashboards and tile alerting.
New rules start as disabled drafts. Each edit, enable/disable action and
rollback appends a rule version; edits and rollbacks require review and a new
live test. The browser offers enable only for the saved definition that was
tested. The API requires the current rule version for mutations. Existing
scheduled alerts continue through the same evaluator.

A rule keeps its own Source ID, predicate, language, SELECT aliases and filters.
Editing a shared saved search cannot silently change a versioned rule query. The
catalog returns owned destination IDs, names and service types. Destination
URLs, credentials, headers and bodies remain restricted to credential managers.

Live preview issues protected read queries against the server-owned tenant
binding and writes no rules, findings or notification receipts. It preserves
sampled count weights, numeric group values and complete zero-match buckets. It
accepts at most 200 complete UTC-aligned group windows over seven days. A
failure is a refusal or unavailable result, never a fabricated no-match result.
Tile alerts retain their maintained dashboard authoring path.

## Bounded correlation

Two single-Source shapes are supported:

- `same-entity-window.v1`: distinct first and second events for the same entity
  occur within the configured interval in either order.
- `ordered-pair.v1`: a distinct first event precedes a matching second event for
  the same entity within the configured interval.

The interval is 1–60 minutes. Reads accept at most 5,000 admitted logical
events, 1,000 entities and 200 complete evaluation windows. Limit overflow
refuses the whole evaluation. Unsampled managed logs and traces need their
actual admitted identity version; unknown legacy identities cannot claim exact
correlation. Complete native content conflicts fail before query limits.
Identical physical duplicates count once. Stored nanosecond event time
determines order; equal nanosecond timestamps never prove an ordered sequence.

Events inserted out of order before an evaluation are considered by their stored
event time. Completed windows are not automatically replayed for late arrivals.
The workspace states this limitation. A successful count query proves zero
matching events; missing or unusable tile telemetry remains insufficient data
and cannot close an outstanding incident or create a delivery anchor.

## Ownership, receipts and operator decisions

A deterministic team/rule/window execution and a per-rule lease serialize
workers. The execution pins rule, query and Source metadata before reading. A
query-only expired owner may recover with the same snapshot. Computed finding
metadata is staged before external delivery; a lost owner at that point requires
reconciliation. No raw event payloads or connection credentials enter execution
or case metadata.

A check saves its findings and its messages in one transaction, only while it
still owns the lease. It sends nothing itself. The task `send-notifications`
delivers the messages, so a failed or uncertain send never holds an execution or
the next window. [How an alert sends its messages](alert-messages.md) says what
is sent, when it is tried again and when a problem is repeated.

Releases before this one sent during the check and kept a receipt for each
message. If a send was uncertain, they held the execution and paused the
detection. Such held executions stay held after the upgrade, and the detection
shows an "Evaluation is paused" error that names the oldest one, until someone
decides about it as described below. Reconciling a window removes the error, or
names the next held window if one remains.

### Finding out why a webhook failed

A webhook's address, headers and query values are secrets, so logs, traces and
API replies never contain them or the receiver's reply. A failed send logs
`Failed to send alert webhook`, or `Blocked alert webhook delivery` if we
refused the address, with these fields:

| Field        | Meaning                                              |
| ------------ | ---------------------------------------------------- |
| `webhookId`  | The webhook's ID, as shown by `GET /api/v2/webhooks` |
| `service`    | `slack`, `generic` or `incidentio`                   |
| `resultCode` | Why it failed (see below)                            |
| `reason`     | The same in words                                    |

The result code is `HTTP_` and the status the receiver answered with, `TIMEOUT`,
a connection error such as `ECONNREFUSED` or `ENOTFOUND`, `ADDRESS_REFUSED`,
`BODY_TEMPLATE_INVALID`, `REQUEST_INVALID`, `SECRET_UNREADABLE` when the stored
address [cannot be decrypted](notification-channels.md#if-the-key-is-missing),
`WEBHOOK_DELETED`, or `UNKNOWN`. The sender's own line,
`A message was not sent`, has the same code beside the delivery's ID.

The APIs and MCP return an address as its origin followed by `/****`. Saving
that value back keeps the stored address, headers and query values. A new
address clears any headers and query values that are not sent again.

An analyst reviews the held execution, checks the actual destination, supplies a
reason and chooses confirm delivered or confirm not delivered against the
current execution version. The decision records the actor and repairs staged
finding metadata transactionally. Confirmation does not resend a notification.
Only executions from before the upgrade can need this. Viewers can read findings
and receipts and cannot reconcile or mutate rules. Manual mute uses a bounded
server-clock duration; automatic suppression records the evaluation while
withholding repeated firing notifications per group.

## Historical findings in cases

Finding actions send an owned AlertHistory ID. The server checks its owned
execution and rule version and copies the evaluated rule/query/window and
observed finding metadata. Later rule edits, Source deletion or history
retention cannot alter the attached finding. The existing related-query action
is labelled as a current-rule query and does not claim historical finding
authority. Case attachments keep the existing 500-reference and metadata bounds.
