package clickseclifecycle

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/open-telemetry/opamp-go/protobufs"
	"github.com/open-telemetry/opentelemetry-collector-contrib/extension/opampcustommessages"
	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/connector"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/extension/xextension/storage"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
	"go.uber.org/zap"
)

type retryStorageExtension struct{ client storage.Client }

func (*retryStorageExtension) Start(context.Context, component.Host) error { return nil }
func (*retryStorageExtension) Shutdown(context.Context) error              { return nil }
func (s *retryStorageExtension) GetClient(context.Context, component.Kind, component.ID, string) (storage.Client, error) {
	return s.client, nil
}

type retryMessageExtension struct {
	messages     chan *protobufs.CustomMessage
	unregistered atomic.Bool
	send         func(string, []byte) (chan struct{}, error)
}

func (*retryMessageExtension) Start(context.Context, component.Host) error { return nil }
func (*retryMessageExtension) Shutdown(context.Context) error              { return nil }
func (h *retryMessageExtension) Register(string, ...opampcustommessages.CustomCapabilityRegisterOption) (opampcustommessages.CustomCapabilityHandler, error) {
	return h, nil
}
func (h *retryMessageExtension) Message() <-chan *protobufs.CustomMessage { return h.messages }
func (h *retryMessageExtension) SendMessage(kind string, data []byte) (chan struct{}, error) {
	if h.send != nil {
		return h.send(kind, data)
	}
	sent := make(chan struct{})
	close(sent)
	return sent, nil
}
func (h *retryMessageExtension) Unregister() { h.unregistered.Store(true) }

type retryHost map[component.ID]component.Component

func (h retryHost) GetExtensions() map[component.ID]component.Component { return h }

func TestRestartDuringDestinationOutageRetainsAndRetries(t *testing.T) {
	ctx := context.Background()
	owner := Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	client := newRecordingStorageClient()
	gateway, err := NewGateway(&collectorStore{client: client}, owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	logs := sharedIdentityInput()
	raw, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = gateway.AcceptDurable(ctx, Event{EventID: strings.Repeat("a", 64), RawOTLP: raw}); err != nil {
		t.Fatal(err)
	}
	var available atomic.Bool
	var attempts atomic.Int64
	received := make(chan struct{}, 1)
	next, err := consumer.NewLogs(func(context.Context, plog.Logs) error {
		attempts.Add(1)
		if !available.Load() {
			return errors.New("remote retry budget exhausted")
		}
		select {
		case received <- struct{}{}:
		default:
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	storageID := component.MustNewIDWithName("file_storage", "retry")
	registry := &retryMessageExtension{messages: make(chan *protobufs.CustomMessage)}
	host := retryHost{storageID: &retryStorageExtension{client: client}, component.MustNewID("opamp"): registry}
	collector := &logsConnector{config: Config{Storage: storageID, TeamID: owner.TeamID, PipelineID: owner.PipelineID, GatewayID: owner.GatewayID, Incarnation: owner.Incarnation, Revision: 1, Sinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000}, next: next, settings: connector.Settings{ID: component.MustNewIDWithName("clicksec_lifecycle", "retry"), TelemetrySettings: component.TelemetrySettings{Logger: zap.NewNop()}}}
	t.Cleanup(func() {
		if err := collector.Shutdown(ctx); err != nil {
			t.Error(err)
		}
	})
	if err = collector.Start(ctx, host); err != nil {
		t.Fatalf("restart must retain obligations while destination unavailable: %v", err)
	}
	deadline := time.After(3 * time.Second)
	for attempts.Load() < 2 {
		select {
		case <-deadline:
			t.Fatal("pending raw event was not retried autonomously")
		case <-time.After(10 * time.Millisecond):
		}
	}
	if len(collector.gateway.Pending([]string{"primary"})) != 1 {
		t.Fatal("retry exhaustion discarded raw anchor")
	}
	available.Store(true)
	select {
	case <-received:
	case <-time.After(3 * time.Second):
		t.Fatal("recovered destination received no retry without new input")
	}
	deadline = time.After(time.Second)
	for len(collector.gateway.Pending([]string{"primary"})) != 0 {
		select {
		case <-deadline:
			t.Fatal("acknowledged event did not retire pending anchor")
		case <-time.After(10 * time.Millisecond):
		}
	}
}
