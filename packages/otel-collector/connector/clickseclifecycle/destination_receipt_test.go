package clickseclifecycle

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/open-telemetry/opamp-go/protobufs"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/plog"
)

func TestCandidateReceiptWaitsForEveryIndependentDestination(t *testing.T) {
	ctx := context.Background()
	cfg := independentConfig()
	cfg.TeamID, cfg.PipelineID = strings.Repeat("a", 24), strings.Repeat("b", 24)
	client := newRecordingStorageClient()
	gateway, err := NewGateway(&collectorStore{client: client}, Owner{TeamID: cfg.TeamID, PipelineID: cfg.PipelineID, GatewayID: cfg.GatewayID, Incarnation: cfg.Incarnation}, NoHooks(), GatewayLimits{RequiredSinks: cfg.Sinks, MaxPendingEvents: cfg.MaxPendingEvents, MaxPendingBytes: cfg.MaxPendingBytes})
	if err != nil {
		t.Fatal(err)
	}
	admissionConfig := *cfg
	admissionConfig.SinkPipelines = nil
	admission := &logsConnector{config: admissionConfig, gateway: gateway}
	if err = admission.ConsumeLogs(ctx, sharedIdentityInput()); err != nil {
		t.Fatal(err)
	}
	if _, err = gateway.Switch(ctx, SwitchCommand{CommandID: strings.Repeat("c", 64), OperationID: strings.Repeat("d", 24), FenceEpoch: 1, PriorRevision: 1}); err != nil {
		t.Fatal(err)
	}
	cfg.Revision = 2
	var healthyCount, receipts atomic.Int64
	healthy, _ := consumer.NewLogs(func(context.Context, plog.Logs) error { healthyCount.Add(1); return nil })
	release := make(chan struct{})
	unavailable, _ := consumer.NewLogs(func(ctx context.Context, _ plog.Logs) error {
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	handler := &retryMessageExtension{messages: make(chan *protobufs.CustomMessage), send: func(kind string, _ []byte) (chan struct{}, error) {
		if kind == deliveryReceiptType {
			receipts.Add(1)
		}
		sent := make(chan struct{})
		close(sent)
		return sent, nil
	}}
	c := startIndependentCollector(t, cfg, client, healthy, unavailable, handler)
	defer c.Shutdown(ctx)
	waitUntil(t, func() bool { return healthyCount.Load() == 1 }, "healthy destination did not acknowledge")
	time.Sleep(1200 * time.Millisecond)
	if receipts.Load() != 0 {
		t.Fatal("candidate acknowledged before unavailable destination")
	}
	if len(c.gateway.Pending(cfg.Sinks)) != 1 {
		t.Fatal("raw anchor retired before all acknowledgements")
	}
	close(release)
	waitUntil(t, func() bool { return receipts.Load() == 1 }, "candidate emitted no receipt after every acknowledgement")
	if len(c.gateway.Pending(cfg.Sinks)) != 0 {
		t.Fatal("acknowledged raw anchor remained pending")
	}
}
