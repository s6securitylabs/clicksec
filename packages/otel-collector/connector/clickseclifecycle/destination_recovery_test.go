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
	"go.opentelemetry.io/collector/pipeline"
	"go.uber.org/zap"
)

func independentConfig() *Config {
	return &Config{
		Storage: component.MustNewIDWithName("file_storage", "independent"),
		TeamID:  "team", PipelineID: "pipeline", GatewayID: "gateway", Incarnation: "one",
		Revision: 1, Sinks: []string{"healthy", "unavailable"}, MaxPendingEvents: 2, MaxPendingBytes: 10000,
		SinkPipelines: map[string]pipeline.ID{
			"healthy":     pipeline.NewIDWithName(pipeline.SignalLogs, "healthy"),
			"unavailable": pipeline.NewIDWithName(pipeline.SignalLogs, "unavailable"),
		},
	}
}

func startIndependentCollector(t *testing.T, cfg *Config, client *recordingStorageClient, healthy, unavailable consumer.Logs, handlers ...*retryMessageExtension) *logsConnector {
	t.Helper()
	settings := connector.Settings{ID: component.MustNewIDWithName("clicksec_lifecycle", "independent"), TelemetrySettings: component.TelemetrySettings{Logger: zap.NewNop()}}
	next := connector.NewLogsRouter(map[pipeline.ID]consumer.Logs{
		pipeline.NewIDWithName(pipeline.SignalLogs, "healthy"):     healthy,
		pipeline.NewIDWithName(pipeline.SignalLogs, "unavailable"): unavailable,
	})
	created, err := createLogsToLogs(context.Background(), settings, cfg, next)
	if err != nil {
		t.Fatal(err)
	}
	c := created.(*logsConnector)
	messages := &retryMessageExtension{messages: make(chan *protobufs.CustomMessage)}
	if len(handlers) > 0 {
		messages = handlers[0]
	}
	host := retryHost{
		cfg.Storage:                  &retryStorageExtension{client: client},
		component.MustNewID("opamp"): messages,
	}
	if err = c.Start(context.Background(), host); err != nil {
		t.Fatal(err)
	}
	return c
}

func waitUntil(t *testing.T, condition func() bool, message string) {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for !condition() {
		select {
		case <-deadline:
			t.Fatal(message)
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func TestUnavailableDestinationDoesNotBlockHealthyPeerOrRepeatItsAcknowledgements(t *testing.T) {
	var healthyCount atomic.Int64
	healthy, _ := consumer.NewLogs(func(context.Context, plog.Logs) error { healthyCount.Add(1); return nil })
	release := make(chan struct{})
	entered := make(chan struct{}, 4)
	unavailable, _ := consumer.NewLogs(func(ctx context.Context, _ plog.Logs) error {
		entered <- struct{}{}
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	client := newRecordingStorageClient()
	cfg := independentConfig()
	c := startIndependentCollector(t, cfg, client, healthy, unavailable)
	t.Cleanup(func() { _ = c.Shutdown(context.Background()) })
	submit := func(body string) error {
		logs := sharedIdentityInput()
		logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Body().SetStr(body)
		return c.ConsumeLogs(context.Background(), logs)
	}
	if err := submit("first"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("unavailable destination never started")
	}
	if err := submit("second"); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, func() bool { return healthyCount.Load() == 2 }, "unavailable destination stopped healthy peer")
	waitUntil(t, func() bool { return len(c.gateway.Pending([]string{"healthy"})) == 0 }, "healthy acknowledgements were not persisted independently")
	if len(c.gateway.Pending([]string{"unavailable"})) != 2 {
		t.Fatal("unavailable sink lost raw obligations")
	}
	if err := submit("overflow"); err == nil {
		t.Fatal("full raw queue accepted overflow")
	}
	if err := c.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	c = startIndependentCollector(t, cfg, client, healthy, unavailable)
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("restart did not resume unavailable peer")
	}
	close(release)
	waitUntil(t, func() bool { return len(c.gateway.Pending(cfg.Sinks)) == 0 }, "recovered destination did not drain retained raw obligations")
	if healthyCount.Load() != 2 {
		t.Fatal("restart resent an already acknowledged healthy peer")
	}
}

func TestIndependentRoutesRejectIncompleteOrAmbiguousConsumers(t *testing.T) {
	discard, _ := consumer.NewLogs(func(context.Context, plog.Logs) error { return nil })
	healthyID := pipeline.NewIDWithName(pipeline.SignalLogs, "healthy")
	unavailableID := pipeline.NewIDWithName(pipeline.SignalLogs, "unavailable")
	cases := []struct {
		name   string
		mutate func(*Config, map[pipeline.ID]consumer.Logs)
	}{
		{"missing sink", func(c *Config, _ map[pipeline.ID]consumer.Logs) { delete(c.SinkPipelines, "unavailable") }},
		{"unknown sink", func(c *Config, _ map[pipeline.ID]consumer.Logs) { c.SinkPipelines["unknown"] = healthyID }},
		{"duplicate route", func(c *Config, _ map[pipeline.ID]consumer.Logs) { c.SinkPipelines["unavailable"] = healthyID }},
		{"missing consumer", func(_ *Config, routes map[pipeline.ID]consumer.Logs) { delete(routes, unavailableID) }},
		{"extra consumer", func(_ *Config, routes map[pipeline.ID]consumer.Logs) {
			routes[pipeline.NewIDWithName(pipeline.SignalLogs, "unclaimed")] = discard
		}},
		{"wrong signal", func(c *Config, routes map[pipeline.ID]consumer.Logs) {
			tracesID := pipeline.NewIDWithName(pipeline.SignalTraces, "healthy")
			c.SinkPipelines["healthy"] = tracesID
			delete(routes, healthyID)
			routes[tracesID] = discard
		}},
		{"empty mapping", func(c *Config, _ map[pipeline.ID]consumer.Logs) { c.SinkPipelines = map[string]pipeline.ID{} }},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			cfg := independentConfig()
			routes := map[pipeline.ID]consumer.Logs{healthyID: discard, unavailableID: discard}
			test.mutate(cfg, routes)
			if _, err := createLogsToLogs(context.Background(), connector.Settings{}, cfg, connector.NewLogsRouter(routes)); err == nil {
				t.Fatal("invalid destination route mapping was admitted")
			}
		})
	}
	if _, err := createLogsToLogs(context.Background(), connector.Settings{}, independentConfig(), discard); err == nil {
		t.Fatal("explicit routes accepted a consumer without pipeline routing")
	}
}
