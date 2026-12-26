package clickseclifecycle

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

type Gateway struct {
	mu               sync.Mutex
	store            Store
	state            gatewayState
	hooks            Hooks
	requiredSinks    []string
	maxPendingEvents int
	maxPendingBytes  int
}

const (
	defaultMaxPendingEvents = 10_000
	defaultMaxPendingBytes  = 256 * 1024 * 1024
)

func NewGateway(store Store, owner Owner, hooks Hooks, configured ...GatewayLimits) (*Gateway, error) {
	if owner.TeamID == "" || owner.PipelineID == "" || owner.GatewayID == "" || owner.Incarnation == "" {
		return nil, errors.New("incomplete lifecycle owner")
	}
	if len(configured) > 1 {
		return nil, errors.New("multiple lifecycle limits")
	}
	limits := GatewayLimits{MaxPendingEvents: defaultMaxPendingEvents, MaxPendingBytes: defaultMaxPendingBytes}
	if len(configured) == 1 {
		limits = configured[0]
	}
	if limits.MaxPendingEvents < 1 || limits.MaxPendingBytes < 1 {
		return nil, errors.New("invalid lifecycle pending limits")
	}
	seenSinks := map[string]bool{}
	for _, sink := range limits.RequiredSinks {
		if sink == "" || seenSinks[sink] {
			return nil, errors.New("invalid lifecycle required destinations")
		}
		seenSinks[sink] = true
	}
	state, found, err := store.Load(context.Background())
	if err != nil {
		return nil, fmt.Errorf("load lifecycle state: %w", err)
	}
	if !found {
		state = gatewayState{Version: 1, Owner: owner, Mode: EpochOld, Receipts: map[string]SwitchReceipt{}, DeliveryReceipts: map[uint64]deliveryAnchor{}}
		if err := store.Commit(context.Background(), state); err != nil {
			return nil, err
		}
	} else if (state.Version != 1 && state.Version != 2 && state.Version != 3 && state.Version != 4) || state.Owner != owner || state.Receipts == nil {
		return nil, errors.New("lifecycle state owner/version mismatch")
	}
	if found {
		for _, event := range state.Events {
			seen := map[string]bool{}
			for _, sink := range event.Sinks {
				if !seenSinks[sink] || seen[sink] {
					return nil, errors.New("durable event destinations are not configured")
				}
				seen[sink] = true
			}
		}
		if err := validateOldIdentityState(state); err != nil {
			return nil, err
		}
	}
	if state.DeliveryReceipts == nil {
		state.DeliveryReceipts = map[uint64]deliveryAnchor{}
	}
	if hooks == nil {
		hooks = NoHooks()
	}
	return &Gateway{
		store: store, state: state, hooks: hooks,
		requiredSinks:    append([]string(nil), limits.RequiredSinks...),
		maxPendingEvents: limits.MaxPendingEvents, maxPendingBytes: limits.MaxPendingBytes,
	}, nil
}

func (g *Gateway) Accept(ctx context.Context, event Event) (Epoch, error) {
	accepted, err := g.AcceptDurable(ctx, event)
	return accepted.Epoch, err
}

func oldIdentityHash(eventIDs []string) string {
	identityIDs := append([]string(nil), eventIDs...)
	sort.Strings(identityIDs)
	return fmt.Sprintf("%x", sha256.Sum256([]byte(strings.Join(identityIDs, "\x00"))))
}

func validateOldIdentityState(state gatewayState) error {
	for _, eventID := range state.OldEventIDs {
		if !digestPattern.MatchString(eventID) {
			return errors.New("lifecycle state has an invalid old identity")
		}
	}
	if state.Mode == EpochOld {
		if uint64(len(state.OldEventIDs)) != state.NextSequence || len(state.Receipts) != 0 {
			return errors.New("lifecycle state has an incomplete old identity set")
		}
		return nil
	}
	if len(state.Receipts) == 0 {
		return errors.New("fenced lifecycle state has no switch receipt")
	}
	digest := oldIdentityHash(state.OldEventIDs)
	for _, receipt := range state.Receipts {
		if receipt.LastOldSequence != uint64(len(state.OldEventIDs)) || receipt.IdentityHash != digest {
			return errors.New("switch receipt does not match the old identity set")
		}
	}
	return nil
}

func (g *Gateway) AcceptDurable(ctx context.Context, event Event) (storedEvent, error) {
	if len(event.RawOTLP) == 0 || !digestPattern.MatchString(event.EventID) {
		return storedEvent{}, errors.New("invalid neutral event")
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, pending := range g.state.Events {
		if pending.EventID != event.EventID {
			continue
		}
		if !equivalentRawLogs(pending.RawOTLP, event.RawOTLP) {
			return storedEvent{}, errors.New("lifecycle event identity collision")
		}
		pending.RawOTLP = append([]byte(nil), pending.RawOTLP...)
		if pending.Sinks != nil {
			pending.Sinks = append([]string{}, pending.Sinks...)
		}
		return pending, nil
	}
	if len(g.state.Events) >= g.maxPendingEvents {
		return storedEvent{}, errors.New("durable lifecycle event limit reached")
	}
	pendingBytes := len(event.RawOTLP)
	for _, stored := range g.state.Events {
		pendingBytes += len(stored.RawOTLP)
	}
	if pendingBytes > g.maxPendingBytes {
		return storedEvent{}, errors.New("durable lifecycle byte limit reached")
	}
	next := cloneState(g.state)
	next.NextSequence++
	event.Sequence = next.NextSequence
	accepted := storedEvent{Sequence: event.Sequence, EventID: event.EventID, RawOTLP: append([]byte(nil), event.RawOTLP...), Epoch: next.Mode, Sinks: event.Sinks}
	if event.Sinks != nil {
		seen := map[string]bool{}
		for _, sink := range event.Sinks {
			if !slices.Contains(g.requiredSinks, sink) || seen[sink] {
				return storedEvent{}, errors.New("event destination membership is invalid")
			}
			seen[sink] = true
		}
		accepted.Sinks = append([]string{}, event.Sinks...)
		// Old collectors cannot decode per-event obligations safely.
		next.Version = max(next.Version, 4)
	}
	if event.Sinks == nil || len(event.Sinks) > 0 {
		next.Events = append(next.Events, accepted)
	}
	if accepted.Epoch == EpochOld {
		next.OldEventIDs = append(next.OldEventIDs, accepted.EventID)
	}
	if err := g.store.Commit(ctx, next); err != nil {
		return storedEvent{}, err
	}
	g.state = next
	accepted.RawOTLP = append([]byte(nil), accepted.RawOTLP...)
	if accepted.Sinks != nil {
		accepted.Sinks = append([]string{}, accepted.Sinks...)
	}
	return accepted, nil
}

func (g *Gateway) Switch(ctx context.Context, command SwitchCommand) (SwitchReceipt, error) {
	if command.CommandID == "" || command.FenceEpoch == 0 || command.PriorRevision == 0 {
		return SwitchReceipt{}, errors.New("invalid switch command")
	}
	g.hooks.Reach(BeforeSwitch)
	g.mu.Lock()
	if prior, ok := g.state.Receipts[command.CommandID]; ok {
		g.mu.Unlock()
		return prior, nil
	}
	if g.state.Mode != EpochOld {
		g.mu.Unlock()
		return SwitchReceipt{}, errors.New("gateway is already fenced")
	}
	next := cloneState(g.state)
	next.Mode = EpochHeld
	g.hooks.Reach(DuringSwitchAfterOldClosed)
	identityHash := oldIdentityHash(next.OldEventIDs)
	receipt := SwitchReceipt{CommandID: command.CommandID, OperationID: command.OperationID, Owner: next.Owner, FenceEpoch: command.FenceEpoch, PriorRevision: command.PriorRevision, LastOldSequence: next.NextSequence, IdentityHash: identityHash, DurableAt: time.Now().UTC().Format(time.RFC3339Nano)}
	next.Receipts[command.CommandID] = receipt
	if err := g.store.Commit(ctx, next); err != nil {
		g.mu.Unlock()
		return SwitchReceipt{}, err
	}
	g.state = next
	g.mu.Unlock()
	g.hooks.Reach(AfterDurableReceiptBeforeAck)
	return receipt, nil
}

func (g *Gateway) Lookup(commandID string) (SwitchReceipt, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	receipt, ok := g.state.Receipts[commandID]
	return receipt, ok
}

func (g *Gateway) ActivateCandidate(ctx context.Context, fenceEpoch uint64) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.state.Mode != EpochHeld {
		return errors.New("gateway is not holding")
	}
	matched := false
	for _, receipt := range g.state.Receipts {
		if receipt.FenceEpoch == fenceEpoch {
			matched = true
		}
	}
	if !matched {
		return errors.New("candidate fence is unknown")
	}
	next := cloneState(g.state)
	next.Mode = EpochNew
	if err := g.store.Commit(ctx, next); err != nil {
		return err
	}
	g.state = next
	return nil
}

func (g *Gateway) ActivateRevision(ctx context.Context, revision uint64) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.state.Mode != EpochHeld {
		return nil
	}
	for _, receipt := range g.state.Receipts {
		if receipt.PriorRevision+1 == revision {
			next := cloneState(g.state)
			next.Mode = EpochNew
			if err := g.store.Commit(ctx, next); err != nil {
				return err
			}
			g.state = next
			return nil
		}
		if receipt.PriorRevision == revision {
			return nil
		}
	}
	return errors.New("candidate revision has no durable switch receipt")
}
