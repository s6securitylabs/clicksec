package corelogidentity

import (
	"context"
	"math"
	"testing"

	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/processor"
)

func config() Config {
	return Config{TeamID: "507f1f77bcf86cd799439011", PipelineID: "clicksec-baseline-507f1f77bcf86cd799439011", SourceName: "baseline"}
}
func fixture() plog.Logs {
	ld := plog.NewLogs()
	r := ld.ResourceLogs().AppendEmpty()
	r.SetSchemaUrl("https://example.invalid/resource")
	r.Resource().Attributes().PutStr("service.name", "synthetic-sdk")
	s := r.ScopeLogs().AppendEmpty()
	s.SetSchemaUrl("https://example.invalid/scope")
	s.Scope().SetName("synthetic")
	s.Scope().SetVersion("1")
	l := s.LogRecords().AppendEmpty()
	l.SetTimestamp(1700000000123000000)
	l.SetObservedTimestamp(1700000000123000000)
	l.SetSeverityText("info")
	l.Body().SetStr("constant product message")
	l.Attributes().PutStr("service.instance.id", "owned-sdk")
	return ld
}
func record(ld plog.Logs) plog.LogRecord {
	return ld.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
}
func id(ld plog.Logs) string {
	v, _ := record(ld).Attributes().Get("clicksec.event_id")
	return v.Str()
}
func copyLogs(ld plog.Logs) plog.Logs { out := plog.NewLogs(); ld.CopyTo(out); return out }
func TestShippedSDKMillisecondMetadataDoesNotCollide(t *testing.T) {
	ld := fixture()
	scope := ld.ResourceLogs().At(0).ScopeLogs().At(0)
	first := copyLogs(ld)
	for i := 0; i < 80; i++ {
		var l plog.LogRecord
		if i == 0 {
			l = scope.LogRecords().At(0)
		} else {
			l = scope.LogRecords().AppendEmpty()
			record(first).CopyTo(l)
		}
		l.Attributes().PutInt("ordinaryTaskOrdinal", int64(i))
	}
	stamp(ld, config())
	seen := map[string]bool{}
	for i := 0; i < 80; i++ {
		v, _ := scope.LogRecords().At(i).Attributes().Get("clicksec.event_id")
		if len(v.Str()) != 64 || seen[v.Str()] {
			t.Fatalf("valid distinct SDK metadata collided at %d", i)
		}
		seen[v.Str()] = true
	}
}
func TestCompleteRetainedFieldsAndObservedTimeAffectIdentity(t *testing.T) {
	changes := map[string]func(plog.Logs){
		"timestamp":          func(x plog.Logs) { record(x).SetTimestamp(1700000000123000001) },
		"observedTimestamp":  func(x plog.Logs) { record(x).SetObservedTimestamp(1700000000123000001) },
		"traceID":            func(x plog.Logs) { record(x).SetTraceID(pcommon.TraceID{1}) },
		"spanID":             func(x plog.Logs) { record(x).SetSpanID(pcommon.SpanID{1}) },
		"flags":              func(x plog.Logs) { record(x).SetFlags(1) },
		"severityNumber":     func(x plog.Logs) { record(x).SetSeverityNumber(9) },
		"severityText":       func(x plog.Logs) { record(x).SetSeverityText("warning") },
		"body":               func(x plog.Logs) { record(x).Body().SetStr("other") },
		"resourceSchema":     func(x plog.Logs) { x.ResourceLogs().At(0).SetSchemaUrl("other") },
		"resourceAttributes": func(x plog.Logs) { x.ResourceLogs().At(0).Resource().Attributes().PutStr("host.name", "other") },
		"serviceName":        func(x plog.Logs) { x.ResourceLogs().At(0).Resource().Attributes().PutStr("service.name", "other") },
		"scopeSchema":        func(x plog.Logs) { x.ResourceLogs().At(0).ScopeLogs().At(0).SetSchemaUrl("other") },
		"scopeName":          func(x plog.Logs) { x.ResourceLogs().At(0).ScopeLogs().At(0).Scope().SetName("other") },
		"scopeVersion":       func(x plog.Logs) { x.ResourceLogs().At(0).ScopeLogs().At(0).Scope().SetVersion("other") },
		"scopeAttributes": func(x plog.Logs) {
			x.ResourceLogs().At(0).ScopeLogs().At(0).Scope().Attributes().PutStr("scope.attribute", "other")
		},
		"logAttributes": func(x plog.Logs) { record(x).Attributes().PutStr("ordinary", "other") },
		"instance":      func(x plog.Logs) { record(x).Attributes().PutStr("service.instance.id", "other") },
		"eventName":     func(x plog.Logs) { record(x).SetEventName("other") },
	}
	original := fixture()
	stamp(original, config())
	for name, change := range changes {
		t.Run(name, func(t *testing.T) {
			x := fixture()
			change(x)
			stamp(x, config())
			if id(x) == id(original) {
				t.Fatal("retained input omitted from identity")
			}
		})
	}
}
func TestCanonicalMapsTypedValuesAndReplayAreStable(t *testing.T) {
	a, b := fixture(), fixture()
	for _, x := range []plog.Logs{a, b} {
		m := record(x).Attributes()
		m.PutDouble("nan", math.NaN())
		m.PutDouble("positive", math.Inf(1))
		m.PutDouble("negative", math.Inf(-1))
		m.PutEmptyBytes("bytes").FromRaw([]byte{0, 1, 255})
		m.PutEmptySlice("list").AppendEmpty().SetBool(true)
		m.PutEmpty("nil")
	}
	record(a).Attributes().PutEmptyMap("nested").PutStr("z", "last")
	m, _ := record(a).Attributes().Get("nested")
	m.Map().PutInt("a", 1)
	record(b).Attributes().PutEmptyMap("nested").PutInt("a", 1)
	m, _ = record(b).Attributes().Get("nested")
	m.Map().PutStr("z", "last")
	stamp(a, config())
	stamp(b, config())
	if id(a) != id(b) {
		t.Fatal("map insertion order changed identity")
	}
	original := id(a)
	for _, level := range []pcommon.Map{record(a).Attributes(), a.ResourceLogs().At(0).Resource().Attributes(), a.ResourceLogs().At(0).ScopeLogs().At(0).Scope().Attributes()} {
		for _, key := range reservedKeys {
			level.PutStr(key, "counterfeit")
		}
	}
	stamp(a, config())
	if id(a) != original {
		t.Fatal("caller identity or replay marker influenced identity")
	}
	stamp(a, config())
	if id(a) != original {
		t.Fatal("queue retry restamp changed identity")
	}
	x, y := fixture(), fixture()
	record(x).Attributes().PutInt("typed", 1)
	record(y).Attributes().PutDouble("typed", 1)
	stamp(x, config())
	stamp(y, config())
	if id(x) == id(y) {
		t.Fatal("integer and double framing aliased")
	}
}
func TestNilInputsAndNativeTimestampDefaultRemainRetryStable(t *testing.T) {
	ld := plog.NewLogs()
	s := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty()
	s.LogRecords().AppendEmpty()
	stamp(ld, config())
	r := record(ld)
	if r.Timestamp() != 0 || r.ObservedTimestamp() != 0 {
		t.Fatal("absent producer times were altered")
	}
	before := id(ld)
	stamp(ld, config())
	if id(ld) != before {
		t.Fatal("defaulted log changed on retry")
	}
}
func TestDomainsAndFactoryIsolation(t *testing.T) {
	a, b := fixture(), fixture()
	c := config()
	stamp(a, c)
	c.TeamID = "507f1f77bcf86cd799439012"
	c.PipelineID = "clicksec-baseline-" + c.TeamID
	stamp(b, c)
	if id(a) == id(b) {
		t.Fatal("tenant domain aliased")
	}
	for _, c := range []Config{{}, {TeamID: config().TeamID, PipelineID: "foreign", SourceName: "baseline"}, {TeamID: config().TeamID, PipelineID: config().PipelineID, SourceName: "foreign"}} {
		if c.Validate() == nil {
			t.Fatal("unverified core domain admitted")
		}
	}
	f := NewFactory()
	next, err := consumer.NewLogs(func(_ context.Context, ld plog.Logs) error {
		if id(ld) == "" {
			t.Fatal("forwarded unstamped logs")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c = config()
	p, err := f.CreateLogs(context.Background(), processor.Settings{ID: component.NewID(f.Type())}, &c, next)
	if err != nil {
		t.Fatal(err)
	}
	if !p.Capabilities().MutatesData {
		t.Fatal("fanout must clone before mutation")
	}
	if err := p.ConsumeLogs(context.Background(), fixture()); err != nil {
		t.Fatal(err)
	}
}

func TestCoreLogContractGoldenFrame(t *testing.T) {
	ld := fixture()
	stamp(ld, config())
	if id(ld) != "54dd6d144fb27f66499f9239e26fa97b7b671f3d4847b22b2f7665b883017b5c" {
		t.Fatalf("core contract golden changed: %s", id(ld))
	}
}

func duplicateFixture(t *testing.T, last string) plog.Logs {
	t.Helper()
	raw := `{"resourceLogs":[{"resource":{"attributes":[{"key":"clicksec.pipeline_id","value":{"stringValue":"forged-first"}},{"key":"clicksec.pipeline_id","value":{"stringValue":"forged-last"}}]},"scopeLogs":[{"scope":{"attributes":[{"key":"clicksec.source_name","value":{"stringValue":"forged-first"}},{"key":"clicksec.source_name","value":{"stringValue":"forged-last"}}]},"logRecords":[{"timeUnixNano":"1700000000123000000","attributes":[{"key":"ordinary","value":{"stringValue":"first"}},{"key":"ordinary","value":{"stringValue":"` + last + `"}},{"key":"clicksec.team_id","value":{"stringValue":"forged-first"}},{"key":"clicksec.team_id","value":{"stringValue":"forged-last"}}]}]}]}]}`
	u := plog.JSONUnmarshaler{}
	ld, err := u.UnmarshalLogs([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	return ld
}
func TestDuplicateWireAttributeValuesCannotAliasOrRetainForeignOwnership(t *testing.T) {
	a, b := duplicateFixture(t, "last-a"), duplicateFixture(t, "last-b")
	stamp(a, config())
	stamp(b, config())
	if id(a) == id(b) {
		t.Error("later repeated-key values omitted from identity")
	}
	for _, m := range []pcommon.Map{a.ResourceLogs().At(0).Resource().Attributes(), a.ResourceLogs().At(0).ScopeLogs().At(0).Scope().Attributes(), record(a).Attributes()} {
		m.Range(func(k string, v pcommon.Value) bool {
			if v.Type() == pcommon.ValueTypeStr && (v.Str() == "forged-first" || v.Str() == "forged-last") {
				t.Errorf("foreign reserved ownership remained: %s", k)
			}
			return true
		})
	}
}
