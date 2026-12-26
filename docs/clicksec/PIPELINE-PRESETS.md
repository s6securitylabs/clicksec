# Bounded routing and security parsing

Routes run in authored order against original record or resource attributes,
before processing. A condition compares a string attribute with one of at most
16 named string values. Missing attributes and other value types do not match.
Provider-shaped keys and values (such as `${env:NAME}`) match literal input;
they never read the Collector environment. An absent condition always matches.
`continueMatching: false` stops evaluation
after a matching route. Every selected destination receives the event once,
even when several rules select it. Independent source receivers have independent
routes. OTLP aliases share one receiver and must have equivalent effective rules.
Conditional routes support log destinations. Unconditional source routes also
support traces and metrics without changing metric series identities.

For gateway OTLP log pipelines with terminal-result-capable destinations, durable
admission saves the original event, canonical identity and exact selected
destination set together. Retries and revision changes preserve these saved
obligations. Other supported graphs use a persistent exporter queue per remote
destination. Queue identity is based on pipeline and stable destination identity.

All parsing and mapping presets run the pinned Collector transform component.
The preview executes the same fixed processor graph. Raw bodies are retained;
parsed fields insert only when a native attribute is absent. Parsed `clicksec.*`
keys are discarded so parsing cannot forge identity, tenancy or replay markers.
Malformed or non-object JSON stays visible with `parser.status=unparsed`.

| Preset | Declared input | Additive mapping |
| --- | --- | --- |
| `parse/json-v1` | A JSON object | Original object fields, `parser.status` |
| `parse/auth-json-v1` | `event_type=authentication` | `user`→`user.name`, `source_ip`→`source.ip`, `action`→`event.action`, `outcome`→`event.outcome`, authentication category |
| `parse/network-json-v1` | `event_type=network` | Source/destination IP and integer port, `transport`→`network.transport`, network category |
| `ocsf/auth-json-v1` | Authentication JSON with `action=logon` or `logoff`, nonempty `user`, valid `destination_ip`, `product_name`, `product_vendor`, positive event timestamp | OCSF 1.8.0 Authentication, class 3002, category 3 |
| `ocsf/network-json-v1` | Network JSON with `action=open`, `close`, `reset`, `fail`, `refuse`, `traffic` or `listen`, valid source/destination IP, product name/vendor, positive event timestamp | OCSF 1.8.0 Network Activity, class 4001, category 4 |

The OCSF result is a complete nested object at `attributes.ocsf`, with required
classification, activity, severity, time and metadata fields. The type UID is
`class_uid * 100 + activity_id`. Severity is Unknown (0) unless one of the six
named OCSF severities is declared; success/failure outcomes map to status 1/2.
Integer ports from 0 to 65535 are optional. Metadata retains the original product
name/vendor, schema version, and trusted original event identity when available.
Existing native `ocsf` objects are preserved with mapping status `preserved`. Unsupported events get no new
OCSF object and remain `ocsf.mapping_status=unclassified`. These rules support
the declared fixtures; they do not assign an OCSF class from a source transport.

The mappings are pinned to the upstream [Authentication class](https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/iam/authentication.json),
[Network Activity class](https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/network/network_activity.json),
[base event](https://github.com/ocsf/ocsf-schema/blob/1.8.0/events/base_event.json),
[categories](https://github.com/ocsf/ocsf-schema/blob/1.8.0/categories.json),
[metadata](https://github.com/ocsf/ocsf-schema/blob/1.8.0/objects/metadata.json),
[user](https://github.com/ocsf/ocsf-schema/blob/1.8.0/objects/user.json) and
[network endpoint](https://github.com/ocsf/ocsf-schema/blob/1.8.0/objects/network_endpoint.json)
requirements. Runtime tests exercise both mapped classes and unsupported input,
including required metadata, type IDs, provenance and unchanged raw bodies.
