package clickseclifecycle

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"go.opentelemetry.io/collector/connector"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pipeline"
)

type deliveryTarget struct {
	name  string
	sinks []string
	next  consumer.Logs
	mu    sync.Mutex
	wake  chan struct{}
}

func (c *logsConnector) initializeDeliveryTargets() error {
	c.targetsOnce.Do(func() {
		if c.config.SinkPipelines == nil {
			// Older configurations retain their aggregate contract. Explicit mapping
			// is required before this component can claim independent sink delivery.
			c.targets = []*deliveryTarget{{sinks: append([]string(nil), c.config.Sinks...), next: c.next, wake: make(chan struct{}, 1)}}
			return
		}
		router, ok := c.next.(connector.LogsRouterAndConsumer)
		if !ok || len(c.config.SinkPipelines) != len(c.config.Sinks) || len(router.PipelineIDs()) != len(c.config.Sinks) {
			c.targetsErr = errors.New("lifecycle destination routes must exactly match downstream pipelines")
			return
		}
		seenSinks := map[string]bool{}
		seenPipelines := map[pipeline.ID]bool{}
		for _, sink := range c.config.Sinks {
			id, found := c.config.SinkPipelines[sink]
			if sink == "" || seenSinks[sink] || !found || id.Signal() != pipeline.SignalLogs || seenPipelines[id] {
				c.targetsErr = errors.New("lifecycle destination routes must be complete distinct log pipelines")
				return
			}
			next, err := router.Consumer(id)
			if err != nil {
				c.targetsErr = fmt.Errorf("lifecycle destination pipeline unavailable: %w", err)
				return
			}
			seenSinks[sink] = true
			seenPipelines[id] = true
			c.targets = append(c.targets, &deliveryTarget{name: sink, sinks: []string{sink}, next: next, wake: make(chan struct{}, 1)})
		}
	})
	return c.targetsErr
}

func (c *logsConnector) notifyDelivery() {
	for _, target := range c.targets {
		select {
		case target.wake <- struct{}{}:
		default:
		}
	}
}

// Lifecycle commands wait for every exact destination. Individual background
// workers can continue progressing while a different destination is blocked.
func (c *logsConnector) recoverPending(ctx context.Context) error {
	if err := c.initializeDeliveryTargets(); err != nil {
		return err
	}
	if len(c.targets) == 1 {
		return c.recoverTarget(ctx, c.targets[0])
	}
	results := make(chan error, len(c.targets))
	for _, target := range c.targets {
		go func(target *deliveryTarget) { results <- c.recoverTarget(ctx, target) }(target)
	}
	var result error
	for range c.targets {
		result = errors.Join(result, <-results)
	}
	return result
}
