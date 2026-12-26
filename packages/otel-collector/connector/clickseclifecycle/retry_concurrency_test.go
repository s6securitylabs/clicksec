package clickseclifecycle

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/open-telemetry/opamp-go/protobufs"
	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/connector"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.uber.org/zap"
)

func startRetryCollector(t *testing.T, next consumer.Logs) *logsConnector {
	t.Helper()
	storageID := component.MustNewIDWithName("file_storage", "concurrency")
	registry := &retryMessageExtension{messages: make(chan *protobufs.CustomMessage)}
	host := retryHost{storageID: &retryStorageExtension{client: newRecordingStorageClient()}, component.MustNewID("opamp"): registry}
	c := &logsConnector{config: Config{Storage: storageID, TeamID: "team", PipelineID: "pipeline", GatewayID: "gateway", Incarnation: "one", Revision: 1, Sinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000}, next: next, settings: connector.Settings{ID: component.MustNewIDWithName("clicksec_lifecycle", "concurrency"), TelemetrySettings: component.TelemetrySettings{Logger: zap.NewNop()}}}
	if err := c.Start(context.Background(), host); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestConcurrentRecoveryDoesNotRepeatTerminalDelivery(t *testing.T) {
	entered, release := make(chan struct{}, 1), make(chan struct{})
	var calls atomic.Int64
	next, err := consumer.NewLogs(func(ctx context.Context, _ plog.Logs) error {
		calls.Add(1)
		entered <- struct{}{}
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	c := startRetryCollector(t, next)
	t.Cleanup(func() { _ = c.Shutdown(context.Background()) })
	result := make(chan error, 3)
	go func() { result <- c.ConsumeLogs(context.Background(), sharedIdentityInput()) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("foreground delivery did not start")
	}
	for i := 0; i < 2; i++ {
		go func() { result <- c.recoverPending(context.Background()) }()
	}
	close(release)
	for i := 0; i < 3; i++ {
		select {
		case err := <-result:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(time.Second):
			t.Fatal("overlapping drain did not complete")
		}
	}
	if calls.Load() != 1 || len(c.gateway.Pending(c.config.Sinks)) != 0 {
		t.Fatal("overlapping drains duplicated delivery or failed to retire anchor")
	}
}

func TestShutdownCancelsBlockedDeliveryAndRetainsRawAnchor(t *testing.T) {
	entered := make(chan struct{}, 1)
	next, err := consumer.NewLogs(func(ctx context.Context, _ plog.Logs) error {
		entered <- struct{}{}
		<-ctx.Done()
		return ctx.Err()
	})
	if err != nil {
		t.Fatal(err)
	}
	c := startRetryCollector(t, next)
	result := make(chan error, 1)
	go func() { result <- c.ConsumeLogs(context.Background(), sharedIdentityInput()) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("delivery did not start")
	}
	stopped := make(chan error, 1)
	go func() { stopped <- c.Shutdown(context.Background()) }()
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown did not cancel active export")
	}
	if err := <-result; err != nil {
		t.Fatalf("durable admission failed: %v", err)
	}
	if pending := c.gateway.Pending(c.config.Sinks); len(pending) != 1 || len(pending[0].RawOTLP) == 0 {
		t.Fatal("shutdown discarded unacknowledged payload")
	}
	if err := c.ConsumeLogs(context.Background(), sharedIdentityInput()); err == nil {
		t.Fatal("shutdown collector accepted input")
	}
}

func TestDurableAdmissionDoesNotWaitForRemoteAcknowledgement(t *testing.T) {
	entered := make(chan struct{}, 1)
	next, err := consumer.NewLogs(func(ctx context.Context, _ plog.Logs) error {
		entered <- struct{}{}
		<-ctx.Done()
		return ctx.Err()
	})
	if err != nil {
		t.Fatal(err)
	}
	c := startRetryCollector(t, next)
	t.Cleanup(func() { _ = c.Shutdown(context.Background()) })
	admitted := make(chan error, 1)
	go func() { admitted <- c.ConsumeLogs(context.Background(), sharedIdentityInput()) }()
	select {
	case err := <-admitted:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(200 * time.Millisecond):
		t.Fatal("durable admission waited for remote acknowledgement")
	}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("admitted event did not wake recovery")
	}
	pending := c.gateway.Pending(c.config.Sinks)
	if len(pending) != 1 || len(pending[0].RawOTLP) == 0 {
		t.Fatal("admission was mistaken for terminal delivery")
	}
}
