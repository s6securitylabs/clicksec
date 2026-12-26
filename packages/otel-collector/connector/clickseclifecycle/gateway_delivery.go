package clickseclifecycle

import (
	"context"
	"errors"
	"slices"
	"time"
)

func (g *Gateway) Pending(sinks []string) []Event {
	g.mu.Lock()
	defer g.mu.Unlock()
	pending := make([]Event, 0)
	for _, item := range g.state.Events {
		if item.Epoch == EpochHeld && g.state.Mode != EpochNew {
			continue
		}
		complete := len(sinks) > 0
		for _, sink := range sinks {
			if item.requires(sink) && !item.Terminal[sink] {
				complete = false
			}
		}
		if !complete {
			pending = append(pending, Event{Sequence: item.Sequence, EventID: item.EventID, RawOTLP: append([]byte(nil), item.RawOTLP...), Sinks: append([]string(nil), item.Sinks...)})
		}
	}
	return pending
}

// PendingBoundary bounds a drain even when new input arrives concurrently.
func (g *Gateway) PendingBoundary() uint64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.state.NextSequence
}

// NextPending copies only the next attempted payload, never the whole backlog.
func (g *Gateway) NextPending(sinks []string, after, through uint64) (Event, bool) {
	return g.nextPending(sinks, after, through, 0, false)
}

// NextDuePending keeps a permanently rejected obligation visible and durable
// while avoiding repeated remote attempts before its per-destination deadline.
func (g *Gateway) NextDuePending(sinks []string, after, through uint64, at time.Time) (Event, bool) {
	return g.nextPending(sinks, after, through, at.UnixNano(), true)
}

func (g *Gateway) nextPending(sinks []string, after, through uint64, now int64, dueOnly bool) (Event, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, item := range g.state.Events {
		if item.Sequence <= after || item.Sequence > through || (item.Epoch == EpochHeld && g.state.Mode != EpochNew) {
			continue
		}
		deferred := false
		for _, sink := range sinks {
			if item.requires(sink) && !item.Terminal[sink] && dueOnly && item.Failures[sink].RetryAfterUnixNano > now {
				deferred = true
				break
			}
		}
		if deferred {
			continue
		}
		for _, sink := range sinks {
			if item.requires(sink) && !item.Terminal[sink] {
				return Event{Sequence: item.Sequence, EventID: item.EventID, RawOTLP: append([]byte(nil), item.RawOTLP...), Sinks: append([]string(nil), item.Sinks...)}, true
			}
		}
	}
	return Event{}, false
}

func (g *Gateway) HasDeferredFailures(sinks []string, through uint64, at time.Time) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, item := range g.state.Events {
		if item.Sequence > through || (item.Epoch == EpochHeld && g.state.Mode != EpochNew) {
			continue
		}
		for _, sink := range sinks {
			if item.requires(sink) && !item.Terminal[sink] && item.Failures[sink].RetryAfterUnixNano > at.UnixNano() {
				return true
			}
		}
	}
	return false
}

// PendingFailures is a bounded, payload-free inventory for operator evidence.
func (g *Gateway) PendingFailures(sinks []string, after EventFailureCursor, limit int) []EventFailure {
	if limit < 1 || limit > 100 {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	orderedSinks := append([]string(nil), sinks...)
	slices.Sort(orderedSinks)
	orderedSinks = slices.Compact(orderedSinks)
	failures := make([]EventFailure, 0, min(limit, len(g.state.Events)))
	for _, item := range g.state.Events {
		if item.Sequence < after.Sequence {
			continue
		}
		for _, sink := range orderedSinks {
			if item.Sequence == after.Sequence && sink <= after.Sink {
				continue
			}
			failure, found := item.Failures[sink]
			if !found || !item.requires(sink) || item.Terminal[sink] {
				continue
			}
			failures = append(failures, EventFailure{
				Sequence: item.Sequence, EventID: item.EventID, Sink: sink,
				Reason: failure.Reason, Attempts: failure.Attempts,
				FirstFailedUnixNano:    failure.FirstFailedUnixNano,
				LastFailedUnixNano:     failure.LastFailedUnixNano,
				RetryAfterUnixNano:     failure.RetryAfterUnixNano,
				LastRedriveCommandID:   failure.RedriveCommandID,
				LastRedriveAtUnixNano:  failure.RedriveAtUnixNano,
				LastRedriveActorUserID: failure.RedriveActorUserID,
			})
			if len(failures) == limit {
				return failures
			}
		}
	}
	return failures
}

// MarkPermanentFailure persists the retry schedule with the raw obligation.
// A restart cannot erase the backoff or mistake this event for delivered.
func (g *Gateway) MarkPermanentFailure(ctx context.Context, sequence uint64, sinks []string, reason string, at time.Time) error {
	if len(sinks) == 0 || reason == "" || at.IsZero() {
		return errors.New("permanent failure requires destination, reason and time")
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	next := cloneState(g.state)
	for index := range next.Events {
		item := &next.Events[index]
		if item.Sequence != sequence {
			continue
		}
		if item.Failures == nil {
			item.Failures = map[string]deliveryFailure{}
		}
		seen := map[string]bool{}
		for _, sink := range sinks {
			if sink == "" || seen[sink] || !item.requires(sink) || item.Terminal[sink] {
				return errors.New("permanent failure destination is already terminal or empty")
			}
			seen[sink] = true
			prior := item.Failures[sink]
			attempts := prior.Attempts
			if attempts < ^uint32(0) {
				attempts++
			}
			atNano := max(at.UnixNano(), prior.LastFailedUnixNano)
			delay := min(time.Minute*time.Duration(1<<(min(attempts, uint32(7))-1)), time.Hour)
			first := prior.FirstFailedUnixNano
			if first == 0 {
				first = atNano
			}
			item.Failures[sink] = deliveryFailure{
				Reason: reason, Attempts: attempts, FirstFailedUnixNano: first,
				LastFailedUnixNano: atNano, RetryAfterUnixNano: time.Unix(0, atNano).Add(delay).UnixNano(),
				RedriveCommandID: prior.RedriveCommandID, RedriveAtUnixNano: prior.RedriveAtUnixNano,
				RedriveAttempts: prior.RedriveAttempts, RedriveActorUserID: prior.RedriveActorUserID,
				RedriveReason: prior.RedriveReason, RedrivePriorRetryAfterUnixNano: prior.RedrivePriorRetryAfterUnixNano,
			}
		}
		// Older Collectors know only v1 and would silently drop these fields.
		// Upgrade the state only when durable failure metadata is first written.
		next.Version = max(next.Version, 2)
		if err := g.store.Commit(ctx, next); err != nil {
			return err
		}
		g.state = next
		return nil
	}
	return errors.New("permanent failure sequence not found")
}

// DeliveryReceipt returns the persisted switch boundary only after the
// candidate is active and every saved event visible at this instant has a
// durable terminal/retry anchor for every configured destination.
func (g *Gateway) DeliveryReceipt(ctx context.Context, revision uint64, sinks []string) (SwitchReceipt, uint64, string, bool, error) {
	if revision == 0 || len(sinks) == 0 {
		return SwitchReceipt{}, 0, "", false, errors.New("delivery receipt requires revision and sinks")
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.state.Mode != EpochNew {
		return SwitchReceipt{}, 0, "", false, nil
	}
	var matched SwitchReceipt
	for _, receipt := range g.state.Receipts {
		if receipt.PriorRevision+1 == revision && receipt.OperationID != "" {
			matched = receipt
			break
		}
	}
	if matched.CommandID == "" {
		return SwitchReceipt{}, 0, "", false, nil
	}
	if prior, ok := g.state.DeliveryReceipts[revision]; ok {
		if !equalStrings(prior.Sinks, sinks) {
			return SwitchReceipt{}, 0, "", false, errors.New("delivery receipt destinations changed")
		}
		return matched, prior.Through, prior.DurableAt, true, nil
	}
	for _, item := range g.state.Events {
		for _, sink := range sinks {
			if item.requires(sink) && !item.Terminal[sink] {
				return SwitchReceipt{}, 0, "", false, nil
			}
		}
	}
	next := cloneState(g.state)
	anchor := deliveryAnchor{
		Through:   next.NextSequence,
		Sinks:     append([]string(nil), sinks...),
		DurableAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	next.DeliveryReceipts[revision] = anchor
	if err := g.store.Commit(ctx, next); err != nil {
		return SwitchReceipt{}, 0, "", false, err
	}
	g.state = next
	return matched, anchor.Through, anchor.DurableAt, true, nil
}

func equalStrings(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for index := range left {
		if left[index] != right[index] {
			return false
		}
	}
	return true
}

func (g *Gateway) MarkTerminal(ctx context.Context, sequence uint64, sinks []string) error {
	if len(sinks) == 0 {
		return errors.New("terminal receipt requires sinks")
	}
	for _, sink := range sinks {
		if sink == "" {
			return errors.New("terminal receipt has empty sink")
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	next := cloneState(g.state)
	for index := range next.Events {
		if next.Events[index].Sequence != sequence {
			continue
		}
		if next.Events[index].Terminal == nil {
			next.Events[index].Terminal = map[string]bool{}
		}
		for _, sink := range sinks {
			if !next.Events[index].requires(sink) {
				return errors.New("terminal destination is not an event obligation")
			}
			next.Events[index].Terminal[sink] = true
			delete(next.Events[index].Failures, sink)
		}
		if len(g.requiredSinks) > 0 {
			retained := next.Events[:0]
			for _, item := range next.Events {
				complete := true
				for _, required := range g.requiredSinks {
					if item.requires(required) && !item.Terminal[required] {
						complete = false
						break
					}
				}
				if !complete {
					retained = append(retained, item)
				}
			}
			next.Events = retained
		}
		if err := g.store.Commit(ctx, next); err != nil {
			return err
		}
		g.state = next
		return nil
	}
	return errors.New("terminal receipt sequence not found")
}
