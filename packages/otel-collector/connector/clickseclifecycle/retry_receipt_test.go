package clickseclifecycle

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/open-telemetry/opamp-go/client/types"
	"github.com/open-telemetry/opamp-go/protobufs"
)

func TestDeliveryReceiptResendsAfterLostTransportWithBoundedCadence(t *testing.T) {
	gateway, err := NewGateway(&collectorStore{client: newRecordingStorageClient()}, Owner{TeamID: strings.Repeat("a", 24), PipelineID: strings.Repeat("b", 24), GatewayID: "g", Incarnation: "i"}, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = gateway.Switch(context.Background(), SwitchCommand{CommandID: strings.Repeat("c", 64), OperationID: strings.Repeat("d", 24), FenceEpoch: 1, PriorRevision: 1}); err != nil {
		t.Fatal(err)
	}
	if err = gateway.ActivateRevision(context.Background(), 2); err != nil {
		t.Fatal(err)
	}
	type attempt struct {
		at   time.Time
		kind string
		data []byte
	}
	attempts := make(chan attempt, 3)
	count := 0
	handler := &retryMessageExtension{send: func(kind string, data []byte) (chan struct{}, error) {
		count++
		attempts <- attempt{at: time.Now(), kind: kind, data: append([]byte(nil), data...)}
		if count == 1 {
			return nil, errors.New("disconnected")
		}
		sent := make(chan struct{})
		close(sent)
		return sent, nil
	}}
	c := &logsConnector{gateway: gateway, handler: handler, config: Config{Revision: 2, Sinks: []string{"primary"}, TeamID: strings.Repeat("a", 24), PipelineID: strings.Repeat("b", 24), GatewayID: "g", Incarnation: "i"}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c.wait.Add(1)
	go c.retryReceipts(ctx)
	defer func() { cancel(); c.wait.Wait() }()
	var first attempt
	select {
	case first = <-attempts:
	case <-time.After(time.Second):
		t.Fatal("candidate emitted no delivery receipt")
	}
	if first.kind != deliveryReceiptType {
		t.Fatal("wrong receipt type")
	}
	select {
	case <-attempts:
		t.Fatal("failed receipt retried without cooldown")
	case <-time.After(2 * time.Second):
	}
	select {
	case second := <-attempts:
		if second.at.Sub(first.at) < deliveryReceiptInterval || !bytes.Equal(first.data, second.data) {
			t.Fatal("receipt cadence or persisted exact identity changed")
		}
	case <-time.After(31 * time.Second):
		t.Fatal("lost receipt was not resent")
	}
}

func TestConcurrentReceiptAndCommandSendsWaitForPendingTransport(t *testing.T) {
	var mu sync.Mutex
	var pending chan struct{}
	var sends []string
	handler := &retryMessageExtension{send: func(kind string, _ []byte) (chan struct{}, error) {
		mu.Lock()
		defer mu.Unlock()
		if pending != nil {
			return pending, types.ErrCustomMessagePending
		}
		sent := make(chan struct{})
		pending = sent
		sends = append(sends, kind)
		go func() { time.Sleep(20 * time.Millisecond); mu.Lock(); close(sent); pending = nil; mu.Unlock() }()
		return sent, nil
	}}
	c := &logsConnector{handler: handler}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	result := make(chan error, 2)
	for _, kind := range []string{"command-receipt", deliveryReceiptType} {
		go func(kind string) { result <- c.sendReply(ctx, &protobufs.CustomMessage{Type: kind}) }(kind)
	}
	for i := 0; i < 2; i++ {
		if err := <-result; err != nil {
			t.Fatal(err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(sends) != 2 || sends[0] == sends[1] {
		t.Fatal("concurrent send lost or duplicated a receipt")
	}
}
