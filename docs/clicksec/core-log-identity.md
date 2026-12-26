# Core log identity contract

The verified single-node hot-storage writer uses `clicksec.core-log-id.v1` for
normal `otel_logs`. The shipped SDK can emit multiple distinct records in one
millisecond with equal timestamps, message and severity but different metadata.
Transport-v0 omits that metadata and assigns those records the same trusted
identity; the exact-read collision guard correctly refuses them. The new
contract includes the complete retained log fields and observed timestamp.

Only `getCoreWriterBinding` selects this processor after existing readiness,
physical inventory and credential verification. It runs after maintained
normalization, before batching and the persistent exporter queue. Unmanaged
ingress, other managed writers, rrweb, traces and metrics retain their existing
processor contracts. Existing `clicksec.transport-id.v0` and
`clicksec.event-id.v1` frames and golden vectors are unchanged. Stored and
queued old versions remain old versions.

The stateless logs-only processor removes the six reserved identity, team,
pipeline, source and replay attributes from resource, scope and record
attributes before hashing. It stamps only its configured verified baseline
team/pipeline/source. Its mutating consumer capability requires collector fanout
to clone shared data. It has no disk, network, durable state, configuration keys
or lifecycle connector.

The SHA-256 frame starts with the UTF-8 version plus NUL. It then encodes team,
pipeline, `logs`, `otel` and `baseline`, followed in order by timestamp,
observed timestamp, trace ID, span ID, flags, severity number, severity text,
typed body, resource schema URL and attributes, scope schema URL, name, version
and attributes, record attributes and event name. These cover all native fields
in the core collision guard. Producer times remain unchanged, including zero
values. The pinned native exporter uses observed time when event time is absent
and preserves zero if both are absent. Restamping a queued record retains its
original time inputs and identity.

Strings (`s`) and bytes (`b`) use a one-byte tag plus unsigned big-endian 64-bit
byte length. Unsigned fields (`u`), signed integers (`i`, two's-complement bits)
and doubles (`d`, IEEE-754 bits) carry eight bytes. All NaN payloads use
canonical bits `7ff8000000000000`; infinities remain IEEE values. Boolean (`?`)
carries byte zero or one, empty (`e`) has no payload. Maps (`m`) carry an
eight-byte entry count and UTF-8-key-sorted string/value pairs recursively;
repeated-key pairs keep their wire order and all typed values. Lists (`a`) carry
an eight-byte count and ordered typed values. This avoids JSON's rejection of
accepted nonfinite metadata and preserves byte and numeric types. The contract
has a fixed independent frame golden.

Exact reads recognize the new version only on the admitted log table. They sort
resource, scope and record maps for its content hash, retaining
`service.instance.id`; old versions use the exact previous hash expression.
Identity and replay markers remain excluded, while trusted pipeline/source
provenance remains content. The existing tenant binding, unknown-version
fallback, conflicting-content exception, version mismatch refusal,
virtual/materialized fields and cursor ordering remain enforced. This does not
migrate, repair or suppress conflicting historical rows and does not establish
complete RC acceptance.
