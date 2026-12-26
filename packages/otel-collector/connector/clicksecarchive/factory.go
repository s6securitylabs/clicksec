package clicksecarchive

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"

	"go.opentelemetry.io/collector/client"
	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/connector"
	"go.opentelemetry.io/collector/connector/xconnector"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"
)

var componentType = component.MustNewType("clicksec_archive")
var ownerID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

func (cfg *Config) Validate() error {
	if !ownerID.MatchString(cfg.TeamID) || !ownerID.MatchString(cfg.PipelineID) || cfg.MaxRecords < 1 || cfg.MaxRecords > 10000 || cfg.MaxBytes < 1 || cfg.MaxBytes > 32*1024*1024 || cfg.MaxRecordBytes < 1 || cfg.MaxRecordBytes > 512*1024 {
		return errors.New("archive encoder requires authenticated owner and bounded messages")
	}
	return nil
}
func NewFactory() xconnector.Factory {
	return xconnector.NewFactory(componentType, func() component.Config {
		return &Config{MaxRecords: 10000, MaxBytes: 32 * 1024 * 1024, MaxRecordBytes: 512 * 1024}
	}, xconnector.WithLogsToLogs(createLogs, component.StabilityLevelAlpha), xconnector.WithTracesToLogs(createTraces, component.StabilityLevelAlpha), xconnector.WithMetricsToLogs(createMetrics, component.StabilityLevelAlpha))
}
func create(config component.Config, next consumer.Logs) (*archiveConnector, error) {
	cfg, ok := config.(*Config)
	if !ok {
		return nil, errors.New("archive encoder config is invalid")
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &archiveConnector{config: *cfg, next: next}, nil
}
func createLogs(_ context.Context, _ connector.Settings, cfg component.Config, next consumer.Logs) (connector.Logs, error) {
	return create(cfg, next)
}
func createTraces(_ context.Context, _ connector.Settings, cfg component.Config, next consumer.Logs) (connector.Traces, error) {
	return create(cfg, next)
}
func createMetrics(_ context.Context, _ connector.Settings, cfg component.Config, next consumer.Logs) (connector.Metrics, error) {
	return create(cfg, next)
}

type archiveConnector struct {
	config Config
	next   consumer.Logs
}

func (*archiveConnector) Start(context.Context, component.Host) error { return nil }
func (*archiveConnector) Shutdown(context.Context) error              { return nil }
func (*archiveConnector) Capabilities() consumer.Capabilities {
	return consumer.Capabilities{MutatesData: false}
}
func (c *archiveConnector) ConsumeLogs(ctx context.Context, data plog.Logs) error {
	records, err := encodeLogs(c.config, data)
	if err != nil {
		return err
	}
	return c.deliver(ctx, records)
}
func (c *archiveConnector) ConsumeTraces(ctx context.Context, data ptrace.Traces) error {
	records, err := encodeTraces(c.config, data)
	if err != nil {
		return err
	}
	return c.deliver(ctx, records)
}
func (c *archiveConnector) ConsumeMetrics(ctx context.Context, data pmetric.Metrics) error {
	records, err := encodeMetrics(c.config, data)
	if err != nil {
		return err
	}
	return c.deliver(ctx, records)
}
func (c *archiveConnector) deliver(ctx context.Context, records []Envelope) error {
	for _, record := range records {
		raw, err := json.Marshal(record)
		if err != nil {
			return err
		}
		logs := plog.NewLogs()
		out := logs.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
		// Maintained Kafka raw encoding passes byte bodies verbatim; string
		// bodies are JSON-quoted and would reach Connect as a scalar string.
		out.Body().SetEmptyBytes().FromRaw(raw)
		info := client.FromContext(ctx)
		info.Metadata = client.NewMetadata(map[string][]string{"clicksec-archive-topic": {"clicksec." + record.Signal + ".otlp.v1." + record.TeamToken + "." + record.PipelineToken}, "clicksec-archive-key": {record.TeamToken + ":" + record.EventID}})
		delivery := client.NewContext(ctx, info)
		if err = c.next.ConsumeLogs(delivery, logs); err != nil {
			return err
		}
	}
	return nil
}
