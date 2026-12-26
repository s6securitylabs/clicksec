package clickseclifecycle

import (
	"context"
	"crypto/sha256"
	"fmt"
	"slices"
	"testing"

	"go.opentelemetry.io/collector/pdata/plog"
)

func TestRouteSelectionOrderAndFanout(t *testing.T) {
	resource := plog.NewResourceLogs()
	record := resource.ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.Attributes().PutStr("event.category", "auth")
	routes := []Route{{Sink: "security", When: &RouteCondition{Scope: "record", Attribute: "event.category", Values: []string{"auth"}}}, {Sink: "security"}, {Sink: "archive"}}
	if got := selectSinks(routes, resource, record); !slices.Equal(got, []string{"security", "archive"}) {
		t.Fatal(got)
	}
	routes[0].Stop = true
	if got := selectSinks(routes, resource, record); !slices.Equal(got, []string{"security"}) {
		t.Fatal(got)
	}
	record.Attributes().Remove("event.category")
	if got := selectSinks(routes[:1], resource, record); len(got) != 0 {
		t.Fatal(got)
	}
	if got := selectSinks(routes, resource, record); !slices.Equal(got, []string{"security", "archive"}) {
		t.Fatal(got)
	}
}

func TestDurableMembershipSurvivesRestartAndOnlyRequiresSelectedSinks(t *testing.T) {
	ctx := context.Background()
	store := NewMemoryStore()
	owner := Owner{TeamID: "team", PipelineID: "pipe", GatewayID: "gateway", Incarnation: "instance"}
	limits := GatewayLimits{RequiredSinks: []string{"a", "b"}, MaxPendingEvents: 10, MaxPendingBytes: 1024}
	gateway, err := NewGateway(store, owner, NoHooks(), limits)
	if err != nil {
		t.Fatal(err)
	}
	a, err := gateway.AcceptDurable(ctx, Event{EventID: testDigest("a"), RawOTLP: []byte("a"), Sinks: []string{"a"}})
	if err != nil {
		t.Fatal(err)
	}
	b, err := gateway.AcceptDurable(ctx, Event{EventID: testDigest("b"), RawOTLP: []byte("b"), Sinks: []string{"b"}})
	if err != nil {
		t.Fatal(err)
	}
	gateway, err = NewGateway(store, owner, NoHooks(), limits)
	if err != nil {
		t.Fatal(err)
	}
	if got := gateway.Pending([]string{"a"}); len(got) != 1 || got[0].Sequence != a.Sequence || !slices.Equal(got[0].Sinks, []string{"a"}) {
		t.Fatal(got)
	}
	if got := gateway.Pending([]string{"b"}); len(got) != 1 || got[0].Sequence != b.Sequence {
		t.Fatal(got)
	}
	if err := gateway.MarkTerminal(ctx, a.Sequence, []string{"b"}); err == nil {
		t.Fatal("accepted unrelated terminal receipt")
	}
	if err := gateway.MarkTerminal(ctx, a.Sequence, []string{"a"}); err != nil {
		t.Fatal(err)
	}
	if got := gateway.Pending([]string{"a", "b"}); len(got) != 1 || got[0].Sequence != b.Sequence {
		t.Fatal(got)
	}
	if err := gateway.MarkTerminal(ctx, b.Sequence, []string{"b"}); err != nil {
		t.Fatal(err)
	}
	if got := gateway.Pending([]string{"a", "b"}); len(got) != 0 {
		t.Fatal(got)
	}
}

func testDigest(value string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(value))) }
