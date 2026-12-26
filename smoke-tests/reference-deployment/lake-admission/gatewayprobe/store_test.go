// SPDX-License-Identifier: Apache-2.0
package gatewayprobe

import (
	"bytes"
	"errors"
	"path/filepath"
	"testing"

	"github.com/open-telemetry/opentelemetry-collector-contrib/extension/opampcustommessages"
	"github.com/open-telemetry/opentelemetry-collector-contrib/extension/storage/filestorage"
	"github.com/open-telemetry/opamp-go/protobufs"
)

type fakeHandler struct {
	received chan *protobufs.CustomMessage
	sent     chan *protobufs.CustomMessage
}

func (h *fakeHandler) Message() <-chan *protobufs.CustomMessage { return h.received }

func (h *fakeHandler) SendMessage(messageType string, message []byte) (chan struct{}, error) {
	h.sent <- &protobufs.CustomMessage{Capability: Capability, Type: messageType, Data: message}
	done := make(chan struct{})
	close(done)
	return done, nil
}

func (*fakeHandler) Unregister() {}

type fakeRegistry struct{ handler *fakeHandler }

func (r *fakeRegistry) Register(capability string, _ ...opampcustommessages.CustomCapabilityRegisterOption) (opampcustommessages.CustomCapabilityHandler, error) {
	if capability != Capability {
		return nil, errors.New("wrong capability")
	}
	return r.handler, nil
}

var _ opampcustommessages.CustomCapabilityRegistry = (*fakeRegistry)(nil)

func initialState() State {
	return State{
		TeamID: "team-a", PipelineID: "pipeline-a", Incarnation: "gateway-a-1",
		ActiveRevision: "revision-old", Receipts: map[string]SinkReceipt{},
	}
}

func TestPinnedCollectorAPIsAndAtomicLifecycleState(t *testing.T) {
	// Compiling the exact v0.167.0 factory proves the prospective local OCB
	// module can include the same file_storage extension used by the product.
	if filestorage.NewFactory().Type().String() != "file_storage" {
		t.Fatal("unexpected file storage extension type")
	}

	path := filepath.Join(t.TempDir(), "clicksec-lifecycle.db")
	store, err := Open(path, initialState())
	if err != nil {
		t.Fatal(err)
	}

	old, classification, err := store.Ingest("team-a", "pipeline-a", []byte("raw-old"), "hot", "lake")
	if err != nil || classification != "old" || old.GatewaySequence != 1 {
		t.Fatalf("old ingest: envelope=%+v class=%s err=%v", old, classification, err)
	}
	receipt, err := store.Switch("revision-new", 7, nil)
	if err != nil {
		t.Fatal(err)
	}
	if receipt != (SwitchReceipt{"gateway-a-1", 7, "revision-old", 1}) {
		t.Fatalf("wrong switch receipt: %+v", receipt)
	}

	held, classification, err := store.Ingest("team-a", "pipeline-a", []byte("raw-held"), "hot", "lake")
	if err != nil || classification != "held" || held.GatewaySequence != 2 {
		t.Fatalf("held ingest: envelope=%+v class=%s err=%v", held, classification, err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	restarted, err := Open(path, State{})
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	state, err := restarted.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !state.Holding || state.SwitchReceipt == nil || state.SwitchReceipt.LastOldSequence != 1 {
		t.Fatalf("restart lost durable switch state: %+v", state)
	}
	if len(state.Held) != 1 || !bytes.Equal(state.Held[0].RawOTLP, []byte("raw-held")) {
		t.Fatalf("neutral raw envelope was not recovered: %+v", state.Held)
	}
	if state.Receipts["hot"].Sequence != 1 || state.Receipts["lake"].Status != "durable-retry" {
		t.Fatalf("per-sink receipt anchors were not recovered: %+v", state.Receipts)
	}

	handler := &fakeHandler{received: make(chan *protobufs.CustomMessage, 1), sent: make(chan *protobufs.CustomMessage, 1)}
	registry := &fakeRegistry{handler: handler}
	registered, err := registry.Register(Capability, opampcustommessages.WithMaxQueuedMessages(10))
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte(`{"incarnation":"gateway-a-1","fenceEpoch":7,"priorRevision":"revision-old","lastOldSequence":1}`)
	done, err := registered.SendMessage("switch-receipt", payload)
	if err != nil {
		t.Fatal(err)
	}
	<-done
	sent := <-handler.sent
	if sent.Capability != Capability || sent.Type != "switch-receipt" || !bytes.Equal(sent.Data, payload) {
		t.Fatalf("custom message changed: %+v", sent)
	}
}

func TestDeterministicSwitchCrashWindows(t *testing.T) {
	for _, hook := range []Hook{BeforeSwitch, DuringSwitch, AfterDurableReceipt} {
		t.Run(string(hook), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "clicksec-lifecycle.db")
			store, err := Open(path, initialState())
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err := store.Ingest("team-a", "pipeline-a", []byte("raw"), "hot", "lake"); err != nil {
				t.Fatal(err)
			}
			_, switchErr := store.Switch("revision-new", 9, func(at Hook) error {
				if at == hook {
					return errors.New("deterministic crash")
				}
				return nil
			})
			if switchErr == nil {
				t.Fatal("expected deterministic crash")
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}

			restarted, err := Open(path, State{})
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Close()
			state, err := restarted.Load()
			if err != nil {
				t.Fatal(err)
			}
			committed := state.SwitchReceipt != nil
			if hook == AfterDurableReceipt && !committed {
				t.Fatal("post-receipt crash lost committed switch")
			}
			if hook != AfterDurableReceipt && committed {
				t.Fatal("pre-commit crash leaked partial switch")
			}
		})
	}
}
