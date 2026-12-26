package clickseclifecycle

import (
	"context"
	"testing"

	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func TestCanonicalLogIdentityMatchesPublishedVector(t *testing.T) {
	logs := plog.NewLogs()
	resource := logs.ResourceLogs().AppendEmpty()
	resource.Resource().Attributes().PutStr("service.name", "api")
	resource.Resource().Attributes().PutStr("empty", "")
	scope := resource.ScopeLogs().AppendEmpty()
	scope.Scope().SetName("scope")
	record := scope.LogRecords().AppendEmpty()
	record.SetObservedTimestamp(pcommon.Timestamp(1700000000000000001))
	record.SetTimestamp(pcommon.Timestamp(1700000000000000000))
	traceID := pcommon.TraceID([16]byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff})
	spanID := pcommon.SpanID([8]byte{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77})
	record.SetTraceID(traceID)
	record.SetSpanID(spanID)
	record.SetSeverityNumber(9)
	record.Body().SetStr("hello")
	record.Attributes().PutStr("service.instance.id", "collector-a")
	record.Attributes().PutInt("b", 2)
	record.Attributes().PutStr("a", "x")

	got, err := canonicalLogEventID("team-a", "pipeline-a", resource, scope, record)
	if err != nil {
		t.Fatal(err)
	}
	if got != "d7b9e72b156b8828bf16e102d663390f4c3202c76116465d64c9fa94be30fd38" {
		t.Fatalf("collector identity disagrees with published vector: %s", got)
	}
}

func TestCanonicalLogIdentityIgnoresReservedTransportAndReplayStamps(t *testing.T) {
	logs := plog.NewLogs()
	resource := logs.ResourceLogs().AppendEmpty()
	resource.Resource().Attributes().PutStr("service.name", "api")
	scope := resource.ScopeLogs().AppendEmpty()
	record := scope.LogRecords().AppendEmpty()
	record.SetObservedTimestamp(2)
	record.SetTimestamp(1)
	record.Body().SetStr("payload")
	record.Attributes().PutStr("service.instance.id", "collector-a")
	record.Attributes().PutStr("application.attribute", "preserved")

	unstamped, err := canonicalLogEventID("team-a", "pipeline-a", resource, scope, record)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range []struct{ name, stamp string }{
		{name: "transport", stamp: "a"},
		{name: "canonical replay", stamp: unstamped},
		{name: "spoofed", stamp: "f"},
	} {
		t.Run(value.name, func(t *testing.T) {
			record.Attributes().PutStr("clicksec.event_id", value.stamp)
			record.Attributes().PutStr("clicksec.event_id_version", "path-dependent")
			record.Attributes().PutStr("clicksec.team_id", "foreign-team")
			record.Attributes().PutStr("clicksec.replay_command_id", "command-"+value.name)
			got, gotErr := canonicalLogEventID("team-a", "pipeline-a", resource, scope, record)
			if gotErr != nil {
				t.Fatal(gotErr)
			}
			if got != unstamped {
				t.Fatalf("reserved stamps changed canonical identity: %s != %s", got, unstamped)
			}
		})
	}
}

func TestLifecycleConnectorReplacesUntrustedIdentityWithCanonicalValue(t *testing.T) {
	logs := plog.NewLogs()
	resource := logs.ResourceLogs().AppendEmpty()
	resource.Resource().Attributes().PutStr("service.name", "api")
	scope := resource.ScopeLogs().AppendEmpty()
	record := scope.LogRecords().AppendEmpty()
	record.SetObservedTimestamp(2)
	record.SetTimestamp(1)
	record.Body().SetStr("payload")
	record.Attributes().PutStr("service.instance.id", "collector-a")
	record.Attributes().PutStr("clicksec.event_id", "f"+string(make([]byte, 63)))

	store := NewMemoryStore()
	gateway, err := NewGateway(store, Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: defaultMaxPendingEvents, MaxPendingBytes: defaultMaxPendingBytes})
	if err != nil {
		t.Fatal(err)
	}
	next, err := consumer.NewLogs(func(context.Context, plog.Logs) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	connector := &logsConnector{gateway: gateway, next: next, config: Config{TeamID: "team-a", PipelineID: "pipeline-a", Sinks: []string{"primary"}}}
	if err := connector.ConsumeLogs(context.Background(), logs); err != nil {
		t.Fatal(err)
	}
	state, found, err := store.Load(context.Background())
	if err != nil || !found || len(state.Events) != 1 {
		t.Fatalf("durable state missing: found=%v events=%d err=%v", found, len(state.Events), err)
	}
	request := plogotlp.NewExportRequest()
	if err := request.UnmarshalProto(state.Events[0].RawOTLP); err != nil {
		t.Fatal(err)
	}
	stored := request.Logs().ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
	identity, ok := stored.Attributes().Get("clicksec.event_id")
	if !ok || identity.Str() == "f"+string(make([]byte, 63)) {
		t.Fatalf("untrusted identity survived canonical stamping: %q", identity.Str())
	}
	if version, ok := stored.Attributes().Get("clicksec.event_id_version"); !ok || version.Str() != eventIDVersion {
		t.Fatalf("identity version missing: %q", version.Str())
	}
}
