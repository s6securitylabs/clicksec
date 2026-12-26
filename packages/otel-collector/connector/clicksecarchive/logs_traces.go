package clicksecarchive

import (
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/ptrace"
)

func encodeLogs(cfg Config, input plog.Logs) ([]Envelope, error) {
	buffer, err := prepareEnvelopes(cfg, input.LogRecordCount())
	if err != nil {
		return nil, err
	}
	marshal := &plog.JSONMarshaler{}
	for i := 0; i < input.ResourceLogs().Len(); i++ {
		resource := input.ResourceLogs().At(i)
		for j := 0; j < resource.ScopeLogs().Len(); j++ {
			scope := resource.ScopeLogs().At(j)
			for k := 0; k < scope.LogRecords().Len(); k++ {
				record := scope.LogRecords().At(k)
				if err := validateOwner(cfg, record.Attributes()); err != nil {
					return nil, err
				}
				id, version, err := transportIdentity(record.Attributes(), "logs")
				if err != nil {
					return nil, err
				}
				single := plog.NewLogs()
				r := single.ResourceLogs().AppendEmpty()
				resource.Resource().CopyTo(r.Resource())
				r.SetSchemaUrl(resource.SchemaUrl())
				s := r.ScopeLogs().AppendEmpty()
				scope.Scope().CopyTo(s.Scope())
				s.SetSchemaUrl(scope.SchemaUrl())
				record.CopyTo(s.LogRecords().AppendEmpty())
				raw, err := marshal.MarshalLogs(single)
				if err != nil {
					return nil, err
				}
				if err = buffer.append(newEnvelope(cfg, "logs", "logs_v1", id, version, record.Timestamp(), raw, 0)); err != nil {
					return nil, err
				}
			}
		}
	}
	return buffer.records, nil
}
func encodeTraces(cfg Config, input ptrace.Traces) ([]Envelope, error) {
	buffer, err := prepareEnvelopes(cfg, input.SpanCount())
	if err != nil {
		return nil, err
	}
	marshal := &ptrace.JSONMarshaler{}
	for i := 0; i < input.ResourceSpans().Len(); i++ {
		resource := input.ResourceSpans().At(i)
		for j := 0; j < resource.ScopeSpans().Len(); j++ {
			scope := resource.ScopeSpans().At(j)
			for k := 0; k < scope.Spans().Len(); k++ {
				span := scope.Spans().At(k)
				if err := validateOwner(cfg, span.Attributes()); err != nil {
					return nil, err
				}
				id, version, err := transportIdentity(span.Attributes(), "traces")
				if err != nil {
					return nil, err
				}
				single := ptrace.NewTraces()
				r := single.ResourceSpans().AppendEmpty()
				resource.Resource().CopyTo(r.Resource())
				r.SetSchemaUrl(resource.SchemaUrl())
				s := r.ScopeSpans().AppendEmpty()
				scope.Scope().CopyTo(s.Scope())
				s.SetSchemaUrl(scope.SchemaUrl())
				span.CopyTo(s.Spans().AppendEmpty())
				raw, err := marshal.MarshalTraces(single)
				if err != nil {
					return nil, err
				}
				if err = buffer.append(newEnvelope(cfg, "traces", "traces_v1", id, version, span.StartTimestamp(), raw, 0)); err != nil {
					return nil, err
				}
			}
		}
	}
	return buffer.records, nil
}
