# Pipeline source support matrix (P2)

**Updated 2026-10-19.** The status column is checked against
`@hyperdx/common-utils/clicksec/sourceSupport` by
`packages/common-utils/src/clicksec/__tests__/sourceSupport.test.ts`; the
authoring UI shows the same status next to every source. Edit both together.

A source is **Runtime proven** only when a managed pipeline carrying it has
delivered events end to end in the named executable smoke test. Component
presence in the Collector build, or a configuration that loads, is not support
(C04). **Not runtime-tested** means the rendered configuration loads on the
pinned v0.155.0 Collector (`compiledCollectorConfig.live.test.ts`) and nothing
more. The named `sourceAdapters.live.test.ts` proof runs the actual pinned
Collector with a compiled managed edge graph and an OTLP capture destination; it
does not claim full installed-release or browser acceptance.

| Source kind       | Status                           | Evidence                                              | What has and has not run                                                                                                                                                                                                                                                                                 |
| ----------------- | -------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `otlp`            | Runtime proven                   | `edge-signal-transit.bats`                            | Logs, traces and metrics sent to a managed edge pipeline reach the gateway and `otel_logs`/`otel_traces`/`otel_metrics_*` with span structure, gauge/sum types, temporality and series identity intact.                                                                                                  |
| `syslog`          | Runtime proven                   | `pipeline-syslog.bats`, `sourceAdapters.live.test.ts` | TCP RFC5424 has reference product search and continuous-update proof. The pinned managed edge adapter proof additionally covers TCP/UDP × RFC3164/RFC5424, preserving UTF-8 and structured-data raw bytes and trusted provenance.                                                                        |
| `hostmetrics`     | Runtime proven                   | `edge-signal-transit.bats`                            | A managed edge pipeline scrapes host memory and delivers it through the gateway with tenant attribution. Other scrapers are not individually tested.                                                                                                                                                     |
| `filelog`         | Runtime proven                   | `sourceAdapters.live.test.ts`                         | Compiled managed edge tails the exact include, preserves UTF-8 body and file path, and resumes durable offsets through an actual process restart. OTLP capture destination; installed-release product/browser acceptance remains required. Initial position is typed; persisted offsets take precedence. |
| `journald`        | Not runtime-tested               | —                                                     | Needs `journalctl` on the agent; the Alpine reference Collector images do not ship it. The admitted journald-only Linux agent profile is separate and not a managed pipeline.                                                              |
| `kafka`           | Not runtime-tested               | —                                                     | Loads on the pinned Collector; group IDs are stable hashes of authoritative team/pipeline/source, isolating independent logical inputs. Actual managed broker consumption remains required.                                                                                                              |
| `webhook`         | Runtime proven                   | `sourceAdapters.live.test.ts`                         | Compiled managed edge accepts only the configured path and preserves a multiline UTF-8 request as one body. OTLP capture destination; installed-release product/browser acceptance remains required.                                                                                                     |
| `kubernetes`      | Not runtime-tested               | —                                                     | No Kubernetes runtime or service account exists in any tested deployment. Kubelet now requires hostname/chain verification against the mounted service-account CA; missing trust fails closed.                                                                                                           |
| `windowseventlog` | Not supported on ClickSec agents | —                                                     | Windows-only receiver; ClickSec ships Linux amd64 agents only (D-A05C). Windows-origin events need a maintained compatible sender.                                                                                                                                                                       |

Preview (C04) executes **log** pipelines only. A pipeline routing a metric
source is refused with `unsupported_component` rather than simulated.

## Normalization and bounded security parsing

- P2 ships two additive, source-scoped normalizations: `semconv/syslog` and
  `ecs/base-v1` (ECS 9.4.0). Both are proven on the pinned Collector; raw bodies
  are preserved.
- `ocsf/base-v1` remains a recorded stop (`OCSF_BASE_V1_STOP` in
  `packages/api/src/pipelines/presets/normalization.ts`): Collector source kinds
  are transports, and OCSF `class_uid` identifies event semantics, so a source
  kind alone cannot select a defensible class (C05). Every source kind maps to
  `null`, and the preset cannot be selected.
- Bounded `parse/json-v1`, `parse/auth-json-v1`, and `parse/network-json-v1`
  preserve raw bodies while adding typed security fields. Invalid fields do not
  receive typed normalization, and sender data cannot forge ClickSec markers.
- `ocsf/auth-json-v1` and `ocsf/network-json-v1` implement additive semantic
  mappings pinned to OCSF1.8.0, classes3002 and4001. Required fields, addresses,
  activities and product provenance must pass bounded validation before
  classification. `packages/api/src/pipelines/__tests__/ocsf.live.test.ts`
  proves the mappings, invalid-field refusals and body fidelity on the pinned
  Collector. Source transport alone remains insufficient for classification.

## Selected authentication, firewall and DNS formats (V04-2 slice)

These three version-1 presets are available in the existing processor picker.
The shared [format catalog](../../packages/common-utils/src/clicksec/securityMappings.ts)
and [runtime fixtures](../../packages/api/src/pipelines/__tests__/fixtures/selectedMappings.json)
define their bounds. The fixtures are synthetic representative records based on
public vendor documentation, **not captures of a real workload**. Each body contains one
JSON object; CloudTrail `Records` envelopes and other wrappers are not unpacked.

| Preset | Selected source format | Classification and fields | Records left unclassified |
| --- | --- | --- | --- |
| `security/cloudtrail-console-v1` | AWS CloudTrail 1.08 ConsoleLogin (IAMUser) | `signin.amazonaws.com`, `AwsConsoleSignIn`, `ConsoleLogin`, a nonempty IAM user name, a valid source IP and `Success`/`Failure` are required. Adds ECS authentication category, action, user, source IP and outcome; OCSF 1.8.0 Authentication (3002), Logon (1), with the reported result. | Other versions, identities, actions, unknown outcomes, missing required values or invalid event time. MFA, destination address and authentication protocol are not inferred. |
| `security/suricata-verdict-v1` | Suricata 7 EVE alert final verdict | Requires `event_type=alert`, final `verdict.action=pass` or `drop`, valid endpoints and TCP/UDP. Adds ECS network category, allowed/denied type, packet addresses and valid optional ports; OCSF Network Activity (4001), Traffic (6), with the security-control action. | `alert.action` alone, a missing/unknown final verdict, other event types/transports or invalid addresses/time. No connection success, failure or severity is inferred. |
| `security/suricata-dns-v1` | Suricata 7 EVE DNS query / v2 response | Requires valid TCP/UDP endpoints and an integer DNS ID. Queries need a bounded ASCII hostname question and A/AAAA type; responses need version 2 and NOERROR/NXDOMAIN. Adds ECS DNS fields and OCSF DNS Activity (4003), Query (1) or Response (2). | Other query types or name forms (including empty names, spaces, empty labels or labels longer than 63 characters), response codes, response versions, malformed IDs, missing required values or invalid time. Answers, TTLs, flags and other fields remain in the body. |

Format references: [AWS ConsoleLogin records](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-event-reference-aws-console-sign-in-events.html)
and [Suricata 7.0.11 EVE](https://docs.suricata.io/en/suricata-7.0.11/output/eve/eve-json-format.html).
Schema references: OCSF 1.8.0
[Authentication](https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/iam/authentication.json),
[Network Activity](https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/network/network_activity.json)
and [DNS Activity](https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/network/dns_activity.json).
The additive ECS fields use version 9.4.0. This is a finite mapping toward the
schemas, not full ECS/OCSF parity or a new vendor ingestion integration.

For every retained output, the input body is unchanged, including whitespace,
newlines and UTF-8. Existing attributes, source metadata and OCSF objects are
preserved. Only validated fields are added; arbitrary JSON keys are not promoted
to attributes. Unknown and unsupported fields remain available in the original
record. A preserved upstream OCSF object is not revalidated by these presets.

Native `log.time` is unchanged, including nanoseconds. CloudTrail `eventTime`
must use UTC whole seconds (`YYYY-MM-DDTHH:MM:SSZ`); EVE `timestamp` uses one to
nine fractional digits and a numeric offset (`YYYY-MM-DDTHH:MM:SS.fffffffff+HHMM`).
Both admit valid calendar dates from 1970 through 2099, a positive epoch time,
no leap seconds, and EVE offsets up to 14 hours. Invalid dates are refused before
calling the pinned Collector's time parser. Source time is retained as integer
nanoseconds in `clicksec.mapping.<preset-suffix>.time_unix_nano`; OCSF `time`
uses the same source time truncated to milliseconds. Neither value replaces the
native event time used for ingestion, search and event identity.

Each preset adds `clicksec.mapping.<preset-suffix>.version=1` and a `status` of
`classified`, `unclassified` or `preserved`. For example, the authentication
status key is `clicksec.mapping.cloudtrail-console-v1.status`. `preserved`
means an existing OCSF value was kept; it does not certify that value. These
markers and derived fields do not overwrite existing attributes. Unknown
severity stays OCSF `severity_id=0`. DNS NXDOMAIN is a DNS result code, not an
inferred authentication or transport failure. For firewall verdicts, ECS addresses follow packet direction and OCSF
initiator/responder assignment remains unknown. Suricata 7 DNS uses flow
direction: source is client and destination is server for both queries and
responses. Both ECS and OCSF preserve that orientation. This follows the pinned
[DNS emitter](https://github.com/OISF/suricata/blob/suricata-7.0.11/src/output-json-dns.c)
and [header implementation](https://github.com/OISF/suricata/blob/suricata-7.0.11/src/output-json.c);
response endpoints must not be reversed.

[Selected mapping runtime tests](../../packages/api/src/pipelines/__tests__/selectedMappings.live.test.ts)
exercise the compiled managed gateway graph on Collector v0.155.0 using JSON
strings over OTLP to an OTLP capture destination. They check retained body bytes,
source time, native time, field meanings, unknowns, attribute preservation and
explicit filtering. For each preset, the filtering case acknowledges three
inputs, exports the valid and unknown records, and excludes only the record
selected by `filter/drop`. This does not imply a raw store for filtered inputs.
The [admission tests](../../packages/api/src/pipelines/__tests__/selectedMappings.test.ts)
cover edge/gateway compilation and the preview allowlist, including tamper refusal.

A choice of real workloads, vendor-to-Collector collection, selected-format
filelog/webhook delivery, an installed release image, search/browser journeys,
and independent acceptance remain unproved for this slice. Existing transport
and V04-1 evidence keeps its recorded scope. The held syslog migration and
provider-held archive work remain separate. V04-2, V04, V05 and earlier unresolved
release gates are not complete.
