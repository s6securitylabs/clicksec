package clickseclifecycle

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/open-telemetry/opamp-go/client/types"
	"github.com/open-telemetry/opamp-go/protobufs"
	"github.com/open-telemetry/opentelemetry-collector-contrib/extension/opampcustommessages"
	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/connector"
	"go.opentelemetry.io/collector/connector/xconnector"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/extension/xextension/storage"
	"go.opentelemetry.io/collector/pipeline"
)

var componentType = component.MustNewType("clicksec_lifecycle")

type Config struct {
	Storage          component.ID           `mapstructure:"storage"`
	TeamID           string                 `mapstructure:"team_id"`
	PipelineID       string                 `mapstructure:"pipeline_id"`
	GatewayID        string                 `mapstructure:"gateway_id"`
	Incarnation      string                 `mapstructure:"incarnation"`
	Revision         uint64                 `mapstructure:"revision"`
	Routes           []Route                `mapstructure:"routes"`
	Sinks            []string               `mapstructure:"sinks"`
	SinkPipelines    map[string]pipeline.ID `mapstructure:"sink_pipelines"`
	MaxPendingEvents int                    `mapstructure:"max_pending_events"`
	MaxPendingBytes  int                    `mapstructure:"max_pending_bytes"`
}

func createDefaultConfig() component.Config {
	return &Config{MaxPendingEvents: defaultMaxPendingEvents, MaxPendingBytes: defaultMaxPendingBytes}
}

func NewFactory() xconnector.Factory {
	return xconnector.NewFactory(
		componentType,
		createDefaultConfig,
		xconnector.WithLogsToLogs(createLogsToLogs, component.StabilityLevelAlpha),
	)
}

func createLogsToLogs(
	_ context.Context,
	settings connector.Settings,
	config component.Config,
	next consumer.Logs,
) (connector.Logs, error) {
	cfg, ok := config.(*Config)
	if !ok {
		return nil, errors.New("invalid lifecycle connector config")
	}
	if cfg.Storage.Type().String() == "" || cfg.TeamID == "" || cfg.PipelineID == "" || cfg.GatewayID == "" || cfg.Incarnation == "" || cfg.Revision == 0 || len(cfg.Sinks) == 0 || cfg.MaxPendingEvents < 1 || cfg.MaxPendingBytes < 1 {
		return nil, errors.New("lifecycle connector requires storage and exact owner")
	}
	if err := validateRoutes(cfg.Routes, cfg.Sinks); err != nil {
		return nil, err
	}
	collector := &logsConnector{settings: settings, config: *cfg, next: next}
	if err := collector.initializeDeliveryTargets(); err != nil {
		return nil, err
	}
	return collector, nil
}

type logsConnector struct {
	settings        connector.Settings
	config          Config
	next            consumer.Logs
	client          storage.Client
	gateway         *Gateway
	handler         opampcustommessages.CustomCapabilityHandler
	cancel          context.CancelFunc
	wait            sync.WaitGroup
	operationMu     sync.RWMutex
	stopped         bool
	deliveryContext context.Context
	targetsOnce     sync.Once
	targets         []*deliveryTarget
	targetsErr      error
	shutdownOnce    sync.Once
	shutdownDone    chan struct{}
	shutdownErr     error
}

func (c *logsConnector) Start(ctx context.Context, host component.Host) error {
	if err := c.initializeDeliveryTargets(); err != nil {
		return err
	}
	extension, ok := host.GetExtensions()[c.config.Storage]
	if !ok {
		return fmt.Errorf("lifecycle storage extension %q not found", c.config.Storage)
	}
	storageExtension, ok := extension.(storage.Extension)
	if !ok {
		return fmt.Errorf("lifecycle extension %q is not storage", c.config.Storage)
	}
	client, err := storageExtension.GetClient(ctx, component.KindConnector, c.settings.ID, "state")
	if err != nil {
		return err
	}
	c.client = client
	c.gateway, err = NewGateway(&collectorStore{client: client}, Owner{
		TeamID: c.config.TeamID, PipelineID: c.config.PipelineID,
		GatewayID: c.config.GatewayID, Incarnation: c.config.Incarnation,
	}, NoHooks(), GatewayLimits{
		RequiredSinks: c.config.Sinks, MaxPendingEvents: c.config.MaxPendingEvents,
		MaxPendingBytes: c.config.MaxPendingBytes,
	})
	if err != nil {
		_ = client.Close(ctx)
		return err
	}
	var registry opampcustommessages.CustomCapabilityRegistry
	for _, extension := range host.GetExtensions() {
		candidate, supportsCustomMessages := extension.(opampcustommessages.CustomCapabilityRegistry)
		if supportsCustomMessages {
			if registry != nil {
				_ = client.Close(ctx)
				return errors.New("multiple lifecycle custom message registries")
			}
			registry = candidate
		}
	}
	if registry == nil {
		_ = client.Close(ctx)
		return errors.New("lifecycle custom message registry not found")
	}
	c.handler, err = registry.Register(lifecycleCapability, opampcustommessages.WithMaxQueuedMessages(32))
	if err != nil {
		_ = client.Close(ctx)
		return fmt.Errorf("register lifecycle capability: %w", err)
	}
	if err := c.gateway.ActivateRevision(ctx, c.config.Revision); err != nil {
		c.handler.Unregister()
		_ = client.Close(ctx)
		return err
	}
	runContext, cancel := context.WithCancel(context.Background())
	c.cancel = cancel
	c.deliveryContext = runContext
	c.wait.Add(2 + len(c.targets))
	go c.receiveCommands(runContext)
	for _, target := range c.targets {
		go c.retryDelivery(runContext, target)
	}
	go c.retryReceipts(runContext)
	return nil
}

func (c *logsConnector) Shutdown(ctx context.Context) error {
	c.shutdownOnce.Do(func() {
		c.shutdownDone = make(chan struct{})
		if c.cancel != nil {
			c.cancel()
		}
		go func() {
			// A misbehaving downstream may ignore cancellation. Honor the caller's
			// deadline without closing storage while that drain still owns it.
			c.operationMu.Lock()
			defer c.operationMu.Unlock()
			c.stopped = true
			if c.handler != nil {
				c.handler.Unregister()
			}
			c.wait.Wait()
			if c.client != nil {
				c.shutdownErr = c.client.Close(context.WithoutCancel(ctx))
			}
			close(c.shutdownDone)
		}()
	})
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.shutdownDone:
		return c.shutdownErr
	}
}

func (c *logsConnector) receiveCommands(ctx context.Context) {
	defer c.wait.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case message, open := <-c.handler.Message():
			if !open {
				return
			}
			owner := Owner{TeamID: c.config.TeamID, PipelineID: c.config.PipelineID, GatewayID: c.config.GatewayID, Incarnation: c.config.Incarnation}
			reply, err := c.processCommand(ctx, owner, message)
			if err != nil {
				c.settings.Logger.Warn("rejected lifecycle instruction")
				continue
			}
			if err := c.sendReply(ctx, reply); err != nil {
				c.settings.Logger.Error("lifecycle receipt delivery failed")
			}
		}
	}
}

func (c *logsConnector) processCommand(ctx context.Context, owner Owner, message *protobufs.CustomMessage) (*protobufs.CustomMessage, error) {
	if message != nil && message.Type == failureInventoryRequestType {
		return processFailureInventoryMessage(c.gateway, owner, c.config.Sinks, message, time.Now())
	}
	if message != nil && message.Type == redriveInstructionType {
		return processRedriveMessage(ctx, c.gateway, owner, message, time.Now())
	}
	reply, err := processLifecycleMessage(ctx, c.gateway, owner, c.config.Revision, message)
	if err != nil {
		return nil, err
	}
	// A durable switch receipt is not an authorization to move the control
	// plane until every old item through its sequence boundary has reached the
	// complete fanout. A repeated instruction performs this exact lookup and
	// drain again; it never repeats the atomic switch.
	if err := c.recoverPending(ctx); err != nil {
		return nil, err
	}
	return reply, nil
}

func (c *logsConnector) sendReply(ctx context.Context, reply *protobufs.CustomMessage) error {
	deadline, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	for attempts := 0; attempts < 3; attempts++ {
		sent, err := c.handler.SendMessage(reply.Type, reply.Data)
		if err == nil {
			select {
			case <-sent:
				return nil
			case <-deadline.Done():
				return deadline.Err()
			}
		}
		if !errors.Is(err, types.ErrCustomMessagePending) {
			return err
		}
		select {
		case <-sent:
		case <-deadline.Done():
			return deadline.Err()
		}
	}
	return errors.New("lifecycle receipt retry limit reached")
}

func (c *logsConnector) sendDeliveryReceipt(ctx context.Context) (bool, error) {
	switchReceipt, through, durableAt, found, err := c.gateway.DeliveryReceipt(ctx, c.config.Revision, c.config.Sinks)
	if err != nil || !found {
		return false, err
	}
	data, err := encodeDeliveryReceipt(lifecycleDeliveryReceipt{
		Version: 1, CommandID: switchReceipt.CommandID, TeamID: c.config.TeamID,
		PipelineID: c.config.PipelineID, OperationID: switchReceipt.OperationID,
		GatewayID: c.config.GatewayID, Incarnation: c.config.Incarnation,
		Revision: c.config.Revision, TerminalThroughSequence: through,
		Sinks: append([]string(nil), c.config.Sinks...), DurableAt: durableAt,
	})
	if err != nil {
		return false, err
	}
	return true, c.sendReply(ctx, &protobufs.CustomMessage{Capability: lifecycleCapability, Type: deliveryReceiptType, Data: data})
}

func (c *logsConnector) Capabilities() consumer.Capabilities {
	return consumer.Capabilities{MutatesData: false}
}
