package clickseclifecycle

import (
	"context"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/open-telemetry/opamp-go/protobufs"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func TestRedriveInstructionMatchesAPIProtobufEncoding(t *testing.T) {
	// Encoded independently by protobufjs from the API's proto contract.
	const apiHex = "0a403262326232623262326232623262326232623262326232623262326232623262326232623262326232623262326232623262326232623262326232623262326212186161616161616161616161616161616161616161616161611a186262626262626262626262626262626262626262626262622209676174657761792d612a0d696e6361726e6174696f6e2d6130073a406363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636342077072696d617279480252186464646464646464646464646464646464646464646464645a11456e64706f696e74207265706169726564"
	data, err := hex.DecodeString(apiHex)
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeRedriveInstruction(data)
	if err != nil || got.CommandID != strings.Repeat("2b", 32) || got.Owner.TeamID != strings.Repeat("a", 24) || got.Owner.PipelineID != strings.Repeat("b", 24) || got.Owner.GatewayID != "gateway-a" || got.Owner.Incarnation != "incarnation-a" || got.Sequence != 7 || got.EventID != strings.Repeat("c", 64) || got.Sink != "primary" || got.ExpectedAttempts != 2 || got.ActorUserID != strings.Repeat("d", 24) || got.Reason != "Endpoint repaired" {
		t.Fatalf("API protobuf redrive did not decode exactly: %v, %+v", err, got)
	}
}

func TestRedriveRefusalMatchesAPIProtobufEncoding(t *testing.T) {
	// Encoded independently by protobufjs from the API's proto contract.
	const apiRefusalHex = "0a403262326232623262326232623262326232623262326232623262326232623262326232623262326232623262326232623262326232623262326232623262326212186161616161616161616161616161616161616161616161611a186262626262626262626262626262626262626262626262622209676174657761792d612a0d696e6361726e6174696f6e2d6130073a406363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636342077072696d617279480252186464646464646464646464646464646464646464646464645a11456e64706f696e74207265706169726564620f6661696c7572655f6368616e676564688080c8a19b92f5d918"
	data, err := hex.DecodeString(apiRefusalHex)
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeRedriveRefusal(data)
	if err != nil || got.Code != "failure_changed" || got.ObservedAtUnixNano != 1780000000000000000 || got.Owner.GatewayID != "gateway-a" || got.Sequence != 7 {
		t.Fatalf("API redrive refusal did not decode exactly: %v, %+v", err, got)
	}
}

func TestRedriveWireCommandRequiresExactGatewayAndReturnsDurableReceipt(t *testing.T) {
	ctx := context.Background()
	owner := Owner{TeamID: "aaaaaaaaaaaaaaaaaaaaaaaa", PipelineID: "bbbbbbbbbbbbbbbbbbbbbbbb", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	store := &failOnceStore{MemoryStore: NewMemoryStore()}
	gateway, err := NewGateway(store, owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := plogotlp.NewExportRequestFromLogs(sharedIdentityInput()).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	event, err := gateway.AcceptDurable(ctx, Event{EventID: fmt.Sprintf("%064x", 31), RawOTLP: raw})
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 9, 28, 0, 0, 0, 0, time.UTC)
	if err := gateway.MarkPermanentFailure(ctx, event.Sequence, []string{"primary"}, "permanent_destination", at); err != nil {
		t.Fatal(err)
	}
	command := RedriveCommand{CommandID: fmt.Sprintf("%064x", 32), Owner: owner, Sequence: event.Sequence, EventID: event.EventID, Sink: "primary", ExpectedAttempts: 1, ActorUserID: "cccccccccccccccccccccccc", Reason: "Destination repaired"}
	data, err := encodeRedriveInstruction(command)
	if err != nil {
		t.Fatal(err)
	}
	message := &protobufs.CustomMessage{Capability: lifecycleCapability, Type: redriveInstructionType, Data: data}
	wrong := owner
	wrong.Incarnation = "incarnation-b"
	if _, err := processRedriveMessage(ctx, gateway, wrong, message, at.Add(time.Second)); err == nil {
		t.Fatal("foreign gateway accepted a redrive instruction")
	}
	stale := command
	stale.ExpectedAttempts = 2
	staleData, err := encodeRedriveInstruction(stale)
	if err != nil {
		t.Fatal(err)
	}
	refusal, err := processRedriveMessage(ctx, gateway, owner, &protobufs.CustomMessage{Capability: lifecycleCapability, Type: redriveInstructionType, Data: staleData}, at.Add(5*time.Second))
	if err != nil || refusal.Type != redriveRefusalType {
		t.Fatalf("stale command was not refused: %v, %+v", err, refusal)
	}
	denial, err := decodeRedriveRefusal(refusal.Data)
	if err != nil || denial.Code != "failure_changed" || denial.RedriveCommand != stale {
		t.Fatalf("wrong refusal evidence: %v, %+v", err, denial)
	}
	store.failNext = true
	if reply, err := processRedriveMessage(ctx, gateway, owner, message, at.Add(5*time.Second)); err == nil || reply != nil {
		t.Fatal("storage failure was acknowledged as a durable redrive or terminal refusal")
	}
	reply, err := processRedriveMessage(ctx, gateway, owner, message, at.Add(5*time.Second))
	if err != nil || reply.Type != redriveReceiptType {
		t.Fatalf("redrive command failed: %v, %+v", err, reply)
	}
	receipt, err := decodeRedriveReceipt(reply.Data)
	if err != nil || receipt.RedriveCommand != command || receipt.PriorRetryAfterUnixNano != at.Add(time.Minute).UnixNano() {
		t.Fatalf("redrive receipt mismatch: %v, %+v", err, receipt)
	}
	restarted, err := NewGateway(store, owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	repeated, err := processRedriveMessage(ctx, restarted, owner, message, at.Add(time.Hour))
	if err != nil || string(repeated.Data) != string(reply.Data) {
		t.Fatal("lost wire acknowledgement changed the durable redrive receipt")
	}
	duplicate := append(append([]byte(nil), data...), appendString(nil, 1, command.CommandID)...)
	if _, err := processRedriveMessage(ctx, restarted, owner, &protobufs.CustomMessage{Capability: lifecycleCapability, Type: redriveInstructionType, Data: duplicate}, at.Add(time.Hour)); err == nil {
		t.Fatal("duplicate protobuf field accepted")
	}
}
