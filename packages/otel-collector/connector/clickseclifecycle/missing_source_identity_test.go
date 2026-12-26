package clickseclifecycle

import (
	"context"
	"errors"
	"math"
	"testing"

	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/connector"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/consumer/consumererror"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// namelessInput is what a sender that leaves out service.instance.id sends.
func namelessInput() plog.Logs {
	logs := plog.NewLogs()
	resource := logs.ResourceLogs().AppendEmpty()
	resource.Resource().Attributes().PutStr("service.name", "shared-source")
	resource.Resource().Attributes().PutStr("host.name", "host-a")
	scope := resource.ScopeLogs().AppendEmpty()
	scope.Scope().SetName("scope")
	record := scope.LogRecords().AppendEmpty()
	record.SetTimestamp(1700000000000000000)
	record.SetObservedTimestamp(1700000000000000001)
	record.Body().SetStr("connection refused")
	record.Attributes().PutStr("a", "x")
	record.Attributes().PutInt("b", 2)
	return logs
}

func identityOf(t *testing.T, logs plog.Logs) string {
	t.Helper()
	resource := logs.ResourceLogs().At(0)
	scope := resource.ScopeLogs().At(0)
	id, err := canonicalLogEventID("team-a", "pipeline-a", resource, scope, scope.LogRecords().At(0))
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// The stored identities depend on this value. If a dependency update changes
// it, retries that span the update are stored twice, so do not just replace it.
func TestNamelessLogIdentityMatchesPublishedVector(t *testing.T) {
	const want = "2b6d741ddeb41799e3d5afb00f761ebadd94aa53906cf21721d6b014772e13b0"
	if got := identityOf(t, namelessInput()); got != want {
		t.Fatalf("nameless identity changed: %s", got)
	}
}

func TestNamelessLogIdentityIgnoresOrderAndReservedStamps(t *testing.T) {
	want := identityOf(t, namelessInput())
	logs := namelessInput()
	attributes := identityRecord(logs).Attributes()
	attributes.Clear()
	attributes.PutInt("b", 2)
	attributes.PutStr("clicksec.event_id", "forged")
	attributes.PutStr("clicksec.event_id_version", "forged")
	attributes.PutStr("clicksec.team_id", "forged")
	attributes.PutStr("clicksec.pipeline_id", "forged")
	attributes.PutStr("clicksec.replay_command_id", "forged")
	attributes.PutStr("a", "x")
	logs.ResourceLogs().At(0).Resource().Attributes().PutStr("clicksec.pipeline_id", "forged")
	logs.ResourceLogs().At(0).ScopeLogs().At(0).Scope().Attributes().PutStr("clicksec.pipeline_id", "forged")
	if got := identityOf(t, logs); got != want {
		t.Fatal("attribute order or a reserved stamp changed the identity")
	}
}

func TestNamelessLogsThatDifferAnywhereStaySeparate(t *testing.T) {
	c := equivalenceConnector(t)
	changes := map[string]func(plog.Logs){
		"original": func(plog.Logs) {},
		"other host": func(l plog.Logs) {
			l.ResourceLogs().At(0).Resource().Attributes().PutStr("host.name", "host-b")
		},
		"time":          func(l plog.Logs) { identityRecord(l).SetTimestamp(1700000000000000002) },
		"observed time": func(l plog.Logs) { identityRecord(l).SetObservedTimestamp(1700000000000000002) },
		"body":          func(l plog.Logs) { identityRecord(l).Body().SetStr("connection reset") },
		"severity text": func(l plog.Logs) { identityRecord(l).SetSeverityText("warn") },
		"event name":    func(l plog.Logs) { identityRecord(l).SetEventName("event") },
		"flags":         func(l plog.Logs) { identityRecord(l).SetFlags(1) },
		"number type":   func(l plog.Logs) { identityRecord(l).Attributes().PutDouble("b", 2) },
		"not a number":  func(l plog.Logs) { identityRecord(l).Attributes().PutDouble("b", math.NaN()) },
		"resource schema": func(l plog.Logs) {
			l.ResourceLogs().At(0).SetSchemaUrl("schema")
		},
		"scope schema": func(l plog.Logs) {
			l.ResourceLogs().At(0).ScopeLogs().At(0).SetSchemaUrl("schema")
		},
		"scope attribute": func(l plog.Logs) {
			l.ResourceLogs().At(0).ScopeLogs().At(0).Scope().Attributes().PutStr("a", "x")
		},
	}
	for name, change := range changes {
		logs := namelessInput()
		change(logs)
		logs.MarkReadOnly()
		if err := c.ConsumeLogs(context.Background(), logs); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if saved := len(c.gateway.Pending(c.config.Sinks)); saved != len(changes) {
		t.Fatalf("saved %d of %d different logs", saved, len(changes))
	}
}

func TestNamelessLogIsDeliveredWithATrustedRepeatableIdentity(t *testing.T) {
	var delivered []plog.Logs
	next, err := consumer.NewLogs(func(_ context.Context, value plog.Logs) error {
		delivered = append(delivered, value)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c := identityTestConnector(t, "pipeline-a", next)
	want := identityOf(t, namelessInput())
	// A retry before delivery is one saved record. A retry after delivery is
	// sent again, with the same identity, so that readers can drop the repeat.
	for _, repeats := range []int{2, 1} {
		for range repeats {
			if err := c.ConsumeLogs(context.Background(), namelessInput()); err != nil {
				t.Fatal(err)
			}
		}
		if len(c.gateway.Pending(c.config.Sinks)) != 1 {
			t.Fatal("a retry was saved as a second record")
		}
		if err := c.recoverPending(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(delivered) != 2 {
		t.Fatalf("delivered %d times, want 2", len(delivered))
	}
	for _, logs := range delivered {
		attributes := identityRecord(logs).Attributes()
		assertOneAttribute(t, attributes, "clicksec.event_id", want)
		assertOneAttribute(t, attributes, "clicksec.event_id_version", eventIDVersion)
		assertOneAttribute(t, attributes, "clicksec.team_id", "team-a")
		assertOneAttribute(t, attributes, "clicksec.pipeline_id", "pipeline-a")
		if _, found := attributes.Get("service.instance.id"); found {
			t.Fatal("a sender name was invented")
		}
	}
}

func TestUnsavableRecordDoesNotHoldUpItsBatch(t *testing.T) {
	request := plogotlp.NewExportRequest()
	if err := request.UnmarshalJSON([]byte(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[
		{"body":{"stringValue":"first"}},
		{"body":{"stringValue":"repeated key"},"attributes":[{"key":"a","value":{"stringValue":"1"}},{"key":"a","value":{"stringValue":"2"}}]},
		{"body":{"stringValue":"named, not a number"},"attributes":[{"key":"service.instance.id","value":{"stringValue":"source-a"}}]},
		{"body":{"stringValue":"last"}}]}]}]}`)); err != nil {
		t.Fatal(err)
	}
	logs := request.Logs()
	logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(2).Attributes().PutDouble("value", math.NaN())
	c := equivalenceConnector(t)
	core, seen := observer.New(zap.WarnLevel)
	c.settings = connector.Settings{TelemetrySettings: component.TelemetrySettings{Logger: zap.New(core)}}

	err := c.ConsumeLogs(context.Background(), logs)
	if !consumererror.IsPermanent(err) {
		t.Fatalf("sender would retry for ever: %v", err)
	}
	if s, ok := status.FromError(err); !ok || s.Code() != codes.InvalidArgument {
		t.Fatalf("sender is not told that its data is at fault: %v", err)
	}
	pending := c.gateway.Pending(c.config.Sinks)
	if len(pending) != 2 {
		t.Fatalf("saved %d records, want the 2 good ones", len(pending))
	}
	for index, want := range []string{"first", "last"} {
		saved := plogotlp.NewExportRequest()
		if err := saved.UnmarshalProto(pending[index].RawOTLP); err != nil {
			t.Fatal(err)
		}
		if got := identityRecord(saved.Logs()).Body().Str(); got != want {
			t.Fatalf("saved %q, want %q", got, want)
		}
	}
	entries := seen.All()
	if len(entries) != 1 || entries[0].ContextMap()["refused"] != int64(2) || entries[0].ContextMap()["saved"] != int64(2) {
		t.Fatalf("refusal was not reported once with its counts: %v", entries)
	}
}

type failingStore struct{ Store }

func (failingStore) Commit(context.Context, gatewayState) error { return errors.New("disk is full") }

func TestStorageFaultStillAsksTheSenderToRetry(t *testing.T) {
	c := equivalenceConnector(t)
	c.gateway.store = failingStore{c.gateway.store}
	logs := namelessInput()
	// A record that can never be saved must not turn a passing fault into a refusal.
	bad := logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords()
	identityRecord(logs).CopyTo(bad.AppendEmpty())
	bad.At(0).Attributes().PutStr("service.instance.id", "source-a")
	bad.At(0).Attributes().PutDouble("value", math.NaN())
	if err := c.ConsumeLogs(context.Background(), logs); err == nil || consumererror.IsPermanent(err) {
		t.Fatalf("a storage fault must be retried: %v", err)
	}
}

func TestForgedReservedFieldsNeverReachADestination(t *testing.T) {
	reserved := []string{"clicksec.team_id", "clicksec.event_id", "clicksec.event_id_version", "clicksec.pipeline_id", "clicksec.source_name", "clicksec.replay_command_id"}
	for name, input := range map[string]func() plog.Logs{"named sender": sharedIdentityInput, "no sender name": namelessInput} {
		t.Run(name, func(t *testing.T) {
			var delivered plog.Logs
			next, err := consumer.NewLogs(func(_ context.Context, value plog.Logs) error { delivered = value; return nil })
			if err != nil {
				t.Fatal(err)
			}
			logs := input()
			resource := logs.ResourceLogs().At(0)
			scope := resource.ScopeLogs().At(0)
			for _, key := range reserved {
				resource.Resource().Attributes().PutStr(key, "forged")
				scope.Scope().Attributes().PutStr(key, "forged")
				identityRecord(logs).Attributes().PutStr(key, "forged")
			}
			scope.Scope().Attributes().PutStr("kept", "scope")
			want := identityOf(t, logs)
			c := identityTestConnector(t, "pipeline-a", next)
			if err := c.ConsumeLogs(context.Background(), logs); err != nil {
				t.Fatal(err)
			}
			if err := c.recoverPending(context.Background()); err != nil {
				t.Fatal(err)
			}
			outResource := delivered.ResourceLogs().At(0)
			outScope := outResource.ScopeLogs().At(0).Scope()
			record := identityRecord(delivered).Attributes()
			for _, key := range reserved {
				if _, found := outResource.Resource().Attributes().Get(key); found {
					t.Errorf("forged resource %s was delivered", key)
				}
				if _, found := outScope.Attributes().Get(key); found {
					t.Errorf("forged scope %s was delivered", key)
				}
				if value, found := record.Get(key); found && value.Str() == "forged" {
					t.Errorf("forged record %s was delivered", key)
				}
			}
			assertOneAttribute(t, outResource.Resource().Attributes(), "service.name", "shared-source")
			assertOneAttribute(t, outScope.Attributes(), "kept", "scope")
			assertOneAttribute(t, record, "clicksec.team_id", "team-a")
			assertOneAttribute(t, record, "clicksec.event_id", want)
			assertOneAttribute(t, record, "clicksec.event_id_version", eventIDVersion)
		})
	}
}
