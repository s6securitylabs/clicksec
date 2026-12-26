package clickseclifecycle

import (
	"context"
	"errors"
	"math/rand/v2"
	"time"

	"go.opentelemetry.io/collector/consumer/consumererror"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

const deliveryRetryInterval = time.Second
const deliveryReceiptInterval = 30 * time.Second
const deliveryMaxRetryInterval = 30 * time.Second

var errDeferredPermanentDelivery = errors.New("permanent lifecycle delivery is scheduled for retry")

func recoveryFailureReason(err error) string {
	switch {
	case errors.Is(err, errDurablePayload):
		return "payload"
	case errors.Is(err, errTerminalCommit):
		return "storage"
	case errors.Is(err, errDeferredPermanentDelivery):
		return "deferred_permanent"
	case consumererror.IsPermanent(err):
		return "permanent_destination"
	default:
		return "destination"
	}
}

func (c *logsConnector) recoveryFailures(ctx context.Context, destination string) func(string) {
	var failures metric.Int64Counter
	if c.settings.MeterProvider != nil {
		failures, _ = c.settings.MeterProvider.Meter("clicksec_lifecycle").Int64Counter(
			"clicksec.lifecycle.recovery.failed_attempts",
			metric.WithDescription("Autonomous delivery or receipt attempts that remain pending"),
		)
	}
	return func(reason string) {
		if failures != nil {
			attrs := []attribute.KeyValue{attribute.String("reason", reason)}
			if destination != "" {
				attrs = append(attrs, attribute.String("clicksec.destination.id", destination))
			}
			failures.Add(ctx, 1, metric.WithAttributes(attrs...))
		}
	}
}

// Each destination owns its retry loop; a blocked export never occupies a
// healthy peer's worker or permits retiring that peer's unacknowledged payload.
func (c *logsConnector) retryDelivery(ctx context.Context, target *deliveryTarget) {
	defer c.wait.Done()
	recordFailure := c.recoveryFailures(ctx, target.name)
	retryInterval := deliveryRetryInterval
	for {
		if ctx.Err() != nil {
			return
		}
		delay := deliveryRetryInterval
		var wake <-chan struct{}
		if err := c.recoverTarget(ctx, target); err != nil {
			if ctx.Err() != nil {
				return
			}
			// A deferred obligation is still pending, but no remote attempt failed
			// on this pass. Keep the failed-attempt counter truthful.
			if !errors.Is(err, errDeferredPermanentDelivery) {
				recordFailure(recoveryFailureReason(err))
			}
			delay = time.Duration(float64(retryInterval) * (0.8 + rand.Float64()*0.2))
			retryInterval = min(retryInterval*2, deliveryMaxRetryInterval)
		} else {
			retryInterval = deliveryRetryInterval
			wake = target.wake
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		case <-wake:
			timer.Stop()
		}
	}
}
