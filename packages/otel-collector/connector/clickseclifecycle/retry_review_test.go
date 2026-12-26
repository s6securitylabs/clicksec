package clickseclifecycle

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"testing"
	"time"

	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/consumer/consumererror"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func TestRecoveryCopiesOnlyAttemptedRawPayload(t *testing.T) {
	next, _ := consumer.NewLogs(func(context.Context, plog.Logs) error { return errors.New("unavailable") })
	logs := sharedIdentityInput()
	logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Body().SetStr(string(make([]byte, 65536)))
	raw, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	gateway, err := NewGateway(&collectorStore{client: newRecordingStorageClient()}, Owner{TeamID: "t", PipelineID: "p", GatewayID: "g", Incarnation: "i"}, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 100; i++ {
		gateway.state.Events = append(gateway.state.Events, storedEvent{Sequence: uint64(i), EventID: fmt.Sprintf("%064x", i), RawOTLP: raw, Epoch: EpochOld})
	}
	gateway.state.NextSequence = 100
	c := &logsConnector{gateway: gateway, config: Config{Sinks: []string{"primary"}}, next: next}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for i := 0; i < 5; i++ {
		if c.recoverPending(context.Background()) == nil {
			t.Fatal("failed export returned success")
		}
	}
	runtime.ReadMemStats(&after)
	t.Logf("five single-item failures allocated %d bytes", after.TotalAlloc-before.TotalAlloc)
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 5*1024*1024 {
		t.Fatalf("single-item failures copied backlog: allocated %d bytes", allocated)
	}
}

func TestPermanentRemoteRejectionRetainsOnlyRejectedObligation(t *testing.T) {
	ctx := context.Background()
	gateway, err := NewGateway(&collectorStore{client: newRecordingStorageClient()}, Owner{TeamID: "t", PipelineID: "p", GatewayID: "g", Incarnation: "i"}, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	for i, body := range []string{"reject", "accept"} {
		logs := sharedIdentityInput()
		logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Body().SetStr(body)
		raw, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
		if err != nil {
			t.Fatal(err)
		}
		if _, err = gateway.AcceptDurable(ctx, Event{EventID: fmt.Sprintf("%064x", i+1), RawOTLP: raw}); err != nil {
			t.Fatal(err)
		}
	}
	var delivered int
	next, _ := consumer.NewLogs(func(_ context.Context, logs plog.Logs) error {
		if logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Body().Str() == "reject" {
			return consumererror.NewPermanent(errors.New("remote rejection"))
		}
		delivered++
		return nil
	})
	c := &logsConnector{gateway: gateway, config: Config{Sinks: []string{"primary"}}, next: next}
	err = c.recoverPending(ctx)
	if !consumererror.IsPermanent(err) || recoveryFailureReason(err) != "permanent_destination" || delivered != 1 || len(gateway.Pending(c.config.Sinks)) != 1 {
		t.Fatal("permanent remote rejection blocked or discarded an obligation")
	}
	if recoveryFailureReason(consumererror.NewPermanent(errDurablePayload)) != "payload" || recoveryFailureReason(errTerminalCommit) != "storage" {
		t.Fatal("recovery failure categories are not truthful")
	}
}

func TestPermanentRejectionIsDeferredWithoutBlockingLaterValidDelivery(t *testing.T) {
	ctx := context.Background()
	gateway, err := NewGateway(NewMemoryStore(), Owner{TeamID: "t", PipelineID: "p", GatewayID: "g", Incarnation: "i"}, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	for i, body := range []string{"reject", "accept"} {
		logs := sharedIdentityInput()
		logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Body().SetStr(body)
		raw, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
		if err != nil {
			t.Fatal(err)
		}
		if _, err := gateway.AcceptDurable(ctx, Event{EventID: fmt.Sprintf("%064x", i+1), RawOTLP: raw}); err != nil {
			t.Fatal(err)
		}
	}
	attempts := 0
	delivered := 0
	next, _ := consumer.NewLogs(func(_ context.Context, logs plog.Logs) error {
		if logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Body().Str() == "reject" {
			attempts++
			return consumererror.NewPermanent(errors.New("remote rejection"))
		}
		delivered++
		return nil
	})
	c := &logsConnector{gateway: gateway, config: Config{Sinks: []string{"primary"}}, next: next}
	if err := c.recoverPending(ctx); !consumererror.IsPermanent(err) || attempts != 1 || delivered != 1 {
		t.Fatalf("first recovery changed poison or healthy delivery: %v, attempts=%d delivered=%d", err, attempts, delivered)
	}
	if err := c.recoverPending(ctx); !consumererror.IsPermanent(err) || attempts != 1 {
		t.Fatalf("deferred poison was retried immediately or reported complete: %v, attempts=%d", err, attempts)
	}
	if len(gateway.PendingFailures([]string{"primary"}, EventFailureCursor{}, 10)) != 1 {
		t.Fatal("deferred poison is not visible for operator repair")
	}
}

func TestCorruptPendingPayloadDoesNotBlockLaterValidEvent(t *testing.T) {
	var delivered int
	next, _ := consumer.NewLogs(func(context.Context, plog.Logs) error { delivered++; return nil })
	gateway, err := NewGateway(&collectorStore{client: newRecordingStorageClient()}, Owner{TeamID: "t", PipelineID: "p", GatewayID: "g", Incarnation: "i"}, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 10000})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := plogotlp.NewExportRequestFromLogs(sharedIdentityInput()).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	for i, payload := range [][]byte{{0xff}, raw} {
		if _, err = gateway.AcceptDurable(context.Background(), Event{EventID: fmt.Sprintf("%064x", i+1), RawOTLP: payload}); err != nil {
			t.Fatal(err)
		}
	}
	c := &logsConnector{gateway: gateway, config: Config{Sinks: []string{"primary"}}, next: next}
	if c.recoverPending(context.Background()) == nil {
		t.Fatal("corrupt pending obligation reported complete")
	}
	if delivered != 1 {
		t.Fatal("corrupt first payload blocked valid later event")
	}
	pending := gateway.Pending(c.config.Sinks)
	if len(pending) != 1 || pending[0].RawOTLP[0] != 0xff {
		t.Fatal("corrupt obligation was discarded")
	}
}

func TestShutdownDeadlineDoesNotWaitForeverForDownstream(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	next, _ := consumer.NewLogs(func(context.Context, plog.Logs) error { close(entered); <-release; return nil })
	c := startRetryCollector(t, next)
	consumed := make(chan error, 1)
	go func() { consumed <- c.ConsumeLogs(context.Background(), sharedIdentityInput()) }()
	<-entered
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	stopped := make(chan error, 1)
	go func() { stopped <- c.Shutdown(ctx) }()
	select {
	case err := <-stopped:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("shutdown returned %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Error("shutdown ignored deadline")
	}
	close(release)
	<-consumed
	if len(c.gateway.Pending(c.config.Sinks)) != 1 {
		t.Error("late completion after cancellation retired raw anchor")
	}
	// Await cleanup after releasing the deliberately uncooperative downstream.
	if err := c.Shutdown(context.Background()); err != nil {
		t.Error(err)
	}
}
