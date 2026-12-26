# Kafka log source contract

2026-10-06. Kafka input uses the maintained Collector Kafka receiver 0.167.0.
This document describes the typed source boundary; actual broker consumption,
TLS authentication and failure/restart evidence must accompany runtime support.

## Authoring and signal scope

The source admits logs only. `otlp_proto` and `otlp_json` decode OTLP logs;
`raw` preserves a byte body and `text` preserves a UTF-8 string body. The source
does not admit Kafka trace or metric inputs. The server rejects routes to a
destination whose selected signals omit logs, for every decoder. Maintained
Kafka destination support has its separate signal and acknowledgement contract.

One source subscribes to one exact topic. Topic names use Kafka's letters,
digits, period, underscore and hyphen syntax, with a maximum of 249 characters;
`.` and `..` are invalid. Regex subscription, decoder component IDs and schema
registry configuration are not accepted. JSON bodies needing the bounded
structured parser should use `text` followed by the appropriate parser preset.

The initial offset is `latest` or `earliest`, defaulting to `latest`. Previously
committed consumer offsets take precedence. The consumer group remains a stable
hash of authoritative team, pipeline and source identity; no caller supplies a
group ID. Independent pipelines and source names use independent groups.

## Managed TLS references

TLS is explicit. Existing sources with no `tls` retain their existing transport
configuration. `tls: {}` enables hostname and certificate-chain verification
using system trust. An optional managed CA reference selects broker trust; an
optional paired certificate/key reference supplies client identity. Minimum TLS
is 1.2. The API accepts only owned secret names, never inline PEM, filesystem
paths or insecure verification switches. SASL passwords, CA, client certificate
and client key references all participate in the existing owned secret snapshot
and encrypted materialization boundary. The editor preserves these references
while editing other fields and warns about every unresolved reference.

## Broker acknowledgement boundary

The maintained receiver defaults to marking messages before downstream pipeline
execution. ClickSec instead compiles `message_marking.after: true`, with
`on_error: false` and `on_permanent_error: false`. Successful downstream
admission can advance the broker offset. A failed admission cannot advance it.
This is an at-least-once ingestion contract, not ingress retry deduplication or
an assertion that broker acknowledgement proves every destination has completed.

Non-permanent errors use maintained receiver backoff (one-second initial,
ten-second maximum, no elapsed-time discard). Permanent decode or admission
errors leave the record uncommitted and can pause its partition until a
rebalance. This preserves failed input rather than silently skipping it. The
`clicksec_lifecycle` connector saves each log record before acknowledging the
receiver.

## Verification status

Tests were written before the schema, renderer and editor changes. The source
contract suite has 22 passing tests, including unsafe TLS input, exact-topic
validation, all four decoding choices and refusal of non-log routes. Together
with source runtime, schema and literal resolver tests, the initial focused API
run passed 77 tests before the two signal-refusal cases were added. Four editor
tests pass, including reference preservation and unresolved trust/identity
diagnostics. Actual TLS/SASL broker input, failed-admission offsets and hard
restart remain required runtime acceptance; source status remains unproven.

Pinned upstream behavior is documented in the
[maintained Kafka receiver README](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.167.0/receiver/kafkareceiver/README.md).
