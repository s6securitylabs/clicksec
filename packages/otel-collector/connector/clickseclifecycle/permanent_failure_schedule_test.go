package clickseclifecycle

import (
	"context"
	"fmt"
	"testing"
	"time"

	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func TestPermanentFailureScheduleSurvivesRestartAndRetainsRaw(t *testing.T) {
	ctx := context.Background()
	owner := Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	store := NewMemoryStore()
	gateway, err := NewGateway(store, owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := plogotlp.NewExportRequestFromLogs(sharedIdentityInput()).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	event, err := gateway.AcceptDurable(ctx, Event{EventID: fmt.Sprintf("%064x", 1), RawOTLP: raw})
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 9, 28, 0, 0, 0, 0, time.UTC)
	if err := gateway.MarkPermanentFailure(ctx, event.Sequence, []string{"primary"}, "permanent_destination", at); err != nil {
		t.Fatal(err)
	}
	state, found, err := store.Load(ctx)
	if err != nil || !found || state.Version != 2 {
		t.Fatal("failure metadata did not fence an older state reader")
	}
	restarted, err := NewGateway(store, owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	if _, found := restarted.NextDuePending([]string{"primary"}, 0, restarted.PendingBoundary(), at.Add(59*time.Second)); found {
		t.Fatal("permanent failure retried before its durable deadline")
	}
	if pending, found := restarted.NextDuePending([]string{"primary"}, 0, restarted.PendingBoundary(), at.Add(time.Minute)); !found || pending.EventID != event.EventID || string(pending.RawOTLP) != string(raw) {
		t.Fatal("due retry lost the original raw obligation")
	}
	failures := restarted.PendingFailures([]string{"primary"}, EventFailureCursor{}, 10)
	if len(failures) != 1 || failures[0].EventID != event.EventID || failures[0].Sink != "primary" || failures[0].Attempts != 1 || failures[0].RetryAfterUnixNano != at.Add(time.Minute).UnixNano() {
		t.Fatalf("durable failure inventory is missing or incorrect: %+v", failures)
	}
	if failures[0].FirstFailedUnixNano != at.UnixNano() || failures[0].LastFailedUnixNano != at.UnixNano() {
		t.Fatal("failure times were not retained for operator evidence")
	}
	if err := restarted.MarkPermanentFailure(ctx, event.Sequence, []string{"primary"}, "permanent_destination", at.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, found := restarted.NextDuePending([]string{"primary"}, 0, restarted.PendingBoundary(), at.Add(2*time.Minute)); found {
		t.Fatal("second failure did not lengthen per-item backoff")
	}
	if _, found := restarted.NextDuePending([]string{"primary"}, 0, restarted.PendingBoundary(), at.Add(3*time.Minute)); !found {
		t.Fatal("second failure was not retried after its deadline")
	}
	if err := restarted.MarkTerminal(ctx, event.Sequence, []string{"primary"}); err != nil {
		t.Fatal(err)
	}
	if len(restarted.PendingFailures([]string{"primary"}, EventFailureCursor{}, 10)) != 0 || len(restarted.Pending([]string{"primary"})) != 0 {
		t.Fatal("acknowledged obligation retained a failure or raw payload")
	}
}

func TestPermanentFailureInventoryPagesEverySinkWithoutRawPayload(t *testing.T) {
	ctx := context.Background()
	owner := Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	gateway, err := NewGateway(NewMemoryStore(), owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary", "archive"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := plogotlp.NewExportRequestFromLogs(sharedIdentityInput()).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	event, err := gateway.AcceptDurable(ctx, Event{EventID: fmt.Sprintf("%064x", 1), RawOTLP: raw})
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 9, 28, 0, 0, 0, 0, time.UTC)
	if err := gateway.MarkPermanentFailure(ctx, event.Sequence, []string{"archive"}, "permanent_destination", at); err != nil {
		t.Fatal(err)
	}
	if _, found := gateway.NextDuePending([]string{"primary"}, 0, gateway.PendingBoundary(), at.Add(time.Second)); !found {
		t.Fatal("archived poison schedule blocked a healthy peer")
	}
	if _, found := gateway.NextDuePending([]string{"archive"}, 0, gateway.PendingBoundary(), at.Add(time.Second)); found {
		t.Fatal("failed archive was retried before its deadline")
	}
	if err := gateway.MarkPermanentFailure(ctx, event.Sequence, []string{"primary"}, "permanent_destination", at); err != nil {
		t.Fatal(err)
	}
	first := gateway.PendingFailures([]string{"primary", "archive"}, EventFailureCursor{}, 1)
	if len(first) != 1 || first[0].Sink != "archive" {
		t.Fatalf("first page is not stable: %+v", first)
	}
	second := gateway.PendingFailures([]string{"primary", "archive"}, EventFailureCursor{Sequence: first[0].Sequence, Sink: first[0].Sink}, 1)
	if len(second) != 1 || second[0].Sink != "primary" {
		t.Fatalf("second sink was skipped: %+v", second)
	}
	third := gateway.PendingFailures([]string{"primary", "archive"}, EventFailureCursor{Sequence: second[0].Sequence, Sink: second[0].Sink}, 1)
	if len(third) != 0 {
		t.Fatalf("pagination repeated a failure: %+v", third)
	}
}

func TestPermanentFailureRedrivePreservesRawAndFencesRepeatedCommands(t *testing.T) {
	ctx := context.Background()
	owner := Owner{TeamID: "aaaaaaaaaaaaaaaaaaaaaaaa", PipelineID: "bbbbbbbbbbbbbbbbbbbbbbbb", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	store := &failOnceStore{MemoryStore: NewMemoryStore()}
	gateway, err := NewGateway(store, owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary", "archive"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := plogotlp.NewExportRequestFromLogs(sharedIdentityInput()).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	event, err := gateway.AcceptDurable(ctx, Event{EventID: fmt.Sprintf("%064x", 17), RawOTLP: raw})
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 9, 28, 0, 0, 0, 0, time.UTC)
	if err := gateway.MarkPermanentFailure(ctx, event.Sequence, []string{"archive"}, "permanent_destination", at); err != nil {
		t.Fatal(err)
	}
	command := RedriveCommand{
		CommandID: fmt.Sprintf("%064x", 23), Owner: owner,
		Sequence: event.Sequence, EventID: event.EventID, Sink: "archive",
		ExpectedAttempts: 1, ActorUserID: "cccccccccccccccccccccccc",
		Reason: "Destination endpoint repaired",
	}
	for _, invalid := range []RedriveCommand{
		{CommandID: command.CommandID, Owner: Owner{TeamID: "dddddddddddddddddddddddd", PipelineID: owner.PipelineID, GatewayID: owner.GatewayID, Incarnation: owner.Incarnation}, Sequence: event.Sequence, EventID: event.EventID, Sink: "archive", ExpectedAttempts: 1, ActorUserID: command.ActorUserID, Reason: command.Reason},
		{CommandID: command.CommandID, Owner: owner, Sequence: event.Sequence, EventID: fmt.Sprintf("%064x", 18), Sink: "archive", ExpectedAttempts: 1, ActorUserID: command.ActorUserID, Reason: command.Reason},
		{CommandID: command.CommandID, Owner: owner, Sequence: event.Sequence, EventID: event.EventID, Sink: "primary", ExpectedAttempts: 1, ActorUserID: command.ActorUserID, Reason: command.Reason},
		{CommandID: command.CommandID, Owner: owner, Sequence: event.Sequence, EventID: event.EventID, Sink: "archive", ExpectedAttempts: 2, ActorUserID: command.ActorUserID, Reason: command.Reason},
	} {
		if _, err := gateway.RedriveFailure(ctx, invalid, at.Add(5*time.Second)); err == nil {
			t.Fatal("wrong owner, identity, sink or attempt count redrove a raw obligation")
		}
	}
	if _, found := gateway.NextDuePending([]string{"archive"}, 0, event.Sequence, at.Add(5*time.Second)); found {
		t.Fatal("rejected command changed the retry schedule")
	}
	store.failNext = true
	if _, err := gateway.RedriveFailure(ctx, command, at.Add(5*time.Second)); err == nil {
		t.Fatal("redrive acknowledged a failed durable commit")
	}
	if _, found := gateway.NextDuePending([]string{"archive"}, 0, event.Sequence, at.Add(5*time.Second)); found {
		t.Fatal("failed redrive commit released the retry schedule")
	}
	receipt, err := gateway.RedriveFailure(ctx, command, at.Add(5*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if receipt.CommandID != command.CommandID || receipt.EventID != event.EventID || receipt.Sequence != event.Sequence || receipt.Sink != "archive" || receipt.ActorUserID != command.ActorUserID {
		t.Fatalf("redrive receipt lost exact operator evidence: %+v", receipt)
	}
	if due, found := gateway.NextDuePending([]string{"archive"}, 0, event.Sequence, at.Add(5*time.Second)); !found || due.EventID != event.EventID || string(due.RawOTLP) != string(raw) {
		t.Fatal("redrive did not retain and release the exact raw payload")
	}
	state, found, err := store.Load(ctx)
	if err != nil || !found || state.Version != 3 {
		t.Fatal("redrive did not fence an older state reader")
	}
	restarted, err := NewGateway(store, owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary", "archive"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	repeated, err := restarted.RedriveFailure(ctx, command, at.Add(6*time.Second))
	if err != nil || repeated != receipt {
		t.Fatal("repeated command changed its durable receipt")
	}
	conflict := command
	conflict.Reason = "Different repair"
	if _, err := restarted.RedriveFailure(ctx, conflict, at.Add(6*time.Second)); err == nil {
		t.Fatal("reused command ID accepted different operator evidence")
	}
	if err := restarted.MarkPermanentFailure(ctx, event.Sequence, []string{"archive"}, "permanent_destination", at.Add(6*time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := restarted.RedriveFailure(ctx, command, at.Add(7*time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, found := restarted.NextDuePending([]string{"archive"}, 0, event.Sequence, at.Add(7*time.Second)); found {
		t.Fatal("repeated command bypassed the later failed attempt's backoff")
	}
	failure := restarted.PendingFailures([]string{"archive"}, EventFailureCursor{}, 1)
	if len(failure) != 1 || failure[0].LastRedriveCommandID != command.CommandID || failure[0].LastRedriveActorUserID != command.ActorUserID || failure[0].Attempts != 2 {
		t.Fatalf("retry lost redrive inventory evidence: %+v", failure)
	}
	if err := restarted.MarkTerminal(ctx, event.Sequence, []string{"primary", "archive"}); err != nil {
		t.Fatal(err)
	}
	if pending := restarted.Pending([]string{"archive"}); len(pending) != 0 {
		t.Fatal("completed redrive retained raw payload")
	}
	completed, err := NewGateway(store, owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary", "archive"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	if afterCompletion, err := completed.RedriveFailure(ctx, command, at.Add(time.Hour)); err != nil || afterCompletion != receipt {
		t.Fatal("lost acknowledgement after terminal delivery lost its durable receipt")
	}
	otherEvent, err := completed.AcceptDurable(ctx, Event{EventID: fmt.Sprintf("%064x", 19), RawOTLP: raw})
	if err != nil {
		t.Fatal(err)
	}
	if err := completed.MarkPermanentFailure(ctx, otherEvent.Sequence, []string{"archive"}, "permanent_destination", at); err != nil {
		t.Fatal(err)
	}
	conflict = command
	conflict.Sequence = otherEvent.Sequence
	conflict.EventID = otherEvent.EventID
	if _, err := completed.RedriveFailure(ctx, conflict, at.Add(5*time.Second)); err == nil {
		t.Fatal("reused command ID redrove a different raw obligation")
	}
}
