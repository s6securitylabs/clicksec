package clickseclifecycle

import (
	"context"
	"time"
)

// Exactly one receipt loop covers every destination. A destination worker
// completing its own queue is never sufficient to acknowledge the candidate.
func (c *logsConnector) retryReceipts(ctx context.Context) {
	defer c.wait.Done()
	recordFailure := c.recoveryFailures(ctx, "")
	var lastAttempt time.Time
	for {
		if ctx.Err() != nil {
			return
		}
		if time.Since(lastAttempt) >= deliveryReceiptInterval {
			attempted, err := c.sendDeliveryReceipt(ctx)
			if attempted || err != nil {
				lastAttempt = time.Now()
			}
			if err != nil && ctx.Err() == nil {
				recordFailure("receipt")
			}
		}
		timer := time.NewTimer(deliveryRetryInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
