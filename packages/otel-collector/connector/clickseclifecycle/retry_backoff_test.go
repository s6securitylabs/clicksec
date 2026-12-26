package clickseclifecycle

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func TestAutonomousRetryExpandsDelayAfterFailures(t *testing.T) {
	gateway, err := NewGateway(&collectorStore{client: newRecordingStorageClient()}, Owner{TeamID: "t", PipelineID: "p", GatewayID: "g", Incarnation: "i"}, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	raw, err := plogotlp.NewExportRequestFromLogs(sharedIdentityInput()).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = gateway.AcceptDurable(context.Background(), Event{EventID: strings.Repeat("a", 64), RawOTLP: raw}); err != nil {
		t.Fatal(err)
	}
	attempts := make(chan time.Time, 10)
	next, _ := consumer.NewLogs(func(context.Context, plog.Logs) error { attempts <- time.Now(); return errors.New("unavailable") })
	c := &logsConnector{gateway: gateway, next: next, config: Config{Sinks: []string{"primary"}}}
	ctx, cancel := context.WithCancel(context.Background())
	if err := c.initializeDeliveryTargets(); err != nil {
		t.Fatal(err)
	}
	c.wait.Add(1)
	go c.retryDelivery(ctx, c.targets[0])
	defer func() { cancel(); c.wait.Wait() }()
	var times []time.Time
	for len(times) < 3 {
		select {
		case at := <-attempts:
			times = append(times, at)
		case <-time.After(8 * time.Second):
			t.Fatal("autonomous retry stopped")
		}
	}
	first, second := times[1].Sub(times[0]), times[2].Sub(times[1])
	t.Logf("retry intervals: %s then %s", first, second)
	if first < 750*time.Millisecond || second < 1500*time.Millisecond {
		t.Fatal("failure retry delay did not expand")
	}
}
