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

func TestFailureInventoryRequestMatchesAPIProtobufEncoding(t *testing.T) {
	// Encoded independently by protobufjs from the API's proto contract.
	const apiHex = "0a403261326132613261326132613261326132613261326132613261326132613261326132613261326132613261326132613261326132613261326132613261326112186161616161616161616161616161616161616161616161611a186262626262626262626262626262626262626262626262622209676174657761792d612a0d696e6361726e6174696f6e2d6130073a07617263686976654019"
	data, err := hex.DecodeString(apiHex)
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeFailureInventoryRequest(data)
	if err != nil || got.RequestID != strings.Repeat("2a", 32) || got.Owner.TeamID != strings.Repeat("a", 24) || got.Owner.PipelineID != strings.Repeat("b", 24) || got.Owner.GatewayID != "gateway-a" || got.Owner.Incarnation != "incarnation-a" || got.After.Sequence != 7 || got.After.Sink != "archive" || got.Limit != 25 {
		t.Fatalf("API protobuf request did not decode exactly: %v, %+v", err, got)
	}
}

func TestFailureInventoryWirePagesExactPayloadFreeObligations(t *testing.T) {
	ctx := context.Background()
	owner := Owner{TeamID: "aaaaaaaaaaaaaaaaaaaaaaaa", PipelineID: "bbbbbbbbbbbbbbbbbbbbbbbb", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	gateway, err := NewGateway(NewMemoryStore(), owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary", "archive"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := plogotlp.NewExportRequestFromLogs(sharedIdentityInput()).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	event, err := gateway.AcceptDurable(ctx, Event{EventID: fmt.Sprintf("%064x", 41), RawOTLP: raw})
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 9, 28, 0, 0, 0, 0, time.UTC)
	if err := gateway.MarkPermanentFailure(ctx, event.Sequence, []string{"archive", "primary"}, "permanent_destination", at); err != nil {
		t.Fatal(err)
	}
	request := FailureInventoryRequest{RequestID: fmt.Sprintf("%064x", 42), Owner: owner, Limit: 1}
	data, err := encodeFailureInventoryRequest(request)
	if err != nil {
		t.Fatal(err)
	}
	message := &protobufs.CustomMessage{Capability: lifecycleCapability, Type: failureInventoryRequestType, Data: data}
	wrong := owner
	wrong.GatewayID = "gateway-b"
	if _, err := processFailureInventoryMessage(gateway, wrong, []string{"primary", "archive"}, message, at); err == nil {
		t.Fatal("foreign transport owner read another gateway's inventory")
	}
	reply, err := processFailureInventoryMessage(gateway, owner, []string{"primary", "archive"}, message, at)
	if err != nil || reply.Type != failureInventoryResponseType {
		t.Fatalf("inventory response failed: %v, %+v", err, reply)
	}
	if strings.Contains(string(reply.Data), string(raw)) {
		t.Fatal("failure inventory leaked raw telemetry")
	}
	page, err := decodeFailureInventoryResponse(reply.Data)
	if err != nil || page.RequestID != request.RequestID || page.Owner != owner || len(page.Entries) != 1 || page.Entries[0].Sink != "archive" || page.Entries[0].EventID != event.EventID {
		t.Fatalf("first inventory page mismatch: %v, %+v", err, page)
	}
	request.After = EventFailureCursor{Sequence: page.Entries[0].Sequence, Sink: page.Entries[0].Sink}
	data, err = encodeFailureInventoryRequest(request)
	if err != nil {
		t.Fatal(err)
	}
	reply, err = processFailureInventoryMessage(gateway, owner, []string{"primary", "archive"}, &protobufs.CustomMessage{Capability: lifecycleCapability, Type: failureInventoryRequestType, Data: data}, at)
	if err != nil {
		t.Fatal(err)
	}
	page, err = decodeFailureInventoryResponse(reply.Data)
	if err != nil || len(page.Entries) != 1 || page.Entries[0].Sink != "primary" {
		t.Fatalf("cursor omitted the second failed sink: %v, %+v", err, page)
	}
	command := RedriveCommand{CommandID: fmt.Sprintf("%064x", 43), Owner: owner, Sequence: event.Sequence, EventID: event.EventID, Sink: "primary", ExpectedAttempts: 1, ActorUserID: "cccccccccccccccccccccccc", Reason: "Destination repaired"}
	if _, err := gateway.RedriveFailure(ctx, command, at.Add(5*time.Second)); err != nil {
		t.Fatal(err)
	}
	request.After = EventFailureCursor{}
	request.Limit = 2
	data, err = encodeFailureInventoryRequest(request)
	if err != nil {
		t.Fatal(err)
	}
	reply, err = processFailureInventoryMessage(gateway, owner, []string{"primary", "archive"}, &protobufs.CustomMessage{Capability: lifecycleCapability, Type: failureInventoryRequestType, Data: data}, at.Add(5*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	page, err = decodeFailureInventoryResponse(reply.Data)
	if err != nil || len(page.Entries) != 2 || page.Entries[1].RetryAfterUnixNano != 0 || page.Entries[1].LastRedriveCommandID != command.CommandID {
		t.Fatalf("redriven due failure vanished from inventory: %v, %+v", err, page)
	}
}
