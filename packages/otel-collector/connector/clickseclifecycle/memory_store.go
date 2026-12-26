package clickseclifecycle

import (
	"context"
	"errors"
	"sync"
)

type MemoryStore struct {
	mu      sync.Mutex
	state   gatewayState
	found   bool
	corrupt bool
}

func NewMemoryStore() *MemoryStore { return &MemoryStore{} }

func cloneState(state gatewayState) gatewayState {
	clone := state
	clone.OldEventIDs = append([]string(nil), state.OldEventIDs...)
	clone.Events = make([]storedEvent, len(state.Events))
	for index, event := range state.Events {
		clone.Events[index] = event
		if event.Sinks != nil {
			clone.Events[index].Sinks = append([]string{}, event.Sinks...)
		}
		clone.Events[index].RawOTLP = append([]byte(nil), event.RawOTLP...)
		if event.Terminal != nil {
			clone.Events[index].Terminal = make(map[string]bool, len(event.Terminal))
			for sink, terminal := range event.Terminal {
				clone.Events[index].Terminal[sink] = terminal
			}
		}
		if event.Failures != nil {
			clone.Events[index].Failures = make(map[string]deliveryFailure, len(event.Failures))
			for sink, failure := range event.Failures {
				clone.Events[index].Failures[sink] = failure
			}
		}
	}
	clone.Receipts = make(map[string]SwitchReceipt, len(state.Receipts))
	for key, receipt := range state.Receipts {
		clone.Receipts[key] = receipt
	}
	clone.DeliveryReceipts = make(map[uint64]deliveryAnchor, len(state.DeliveryReceipts))
	for revision, receipt := range state.DeliveryReceipts {
		receipt.Sinks = append([]string(nil), receipt.Sinks...)
		clone.DeliveryReceipts[revision] = receipt
	}
	clone.RedriveReceipts = make(map[string]RedriveReceipt, len(state.RedriveReceipts))
	for commandID, receipt := range state.RedriveReceipts {
		clone.RedriveReceipts[commandID] = receipt
	}
	return clone
}

func (s *MemoryStore) Load(context.Context) (gatewayState, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.corrupt {
		return gatewayState{}, false, errors.New("corrupt lifecycle state")
	}
	return cloneState(s.state), s.found, nil
}

func (s *MemoryStore) Commit(_ context.Context, state gatewayState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.corrupt {
		return errors.New("corrupt lifecycle state")
	}
	s.state, s.found = cloneState(state), true
	return nil
}

func (s *MemoryStore) Receipt(commandID string) (SwitchReceipt, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	receipt, ok := s.state.Receipts[commandID]
	return receipt, ok
}

func (s *MemoryStore) Counts() map[Epoch]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	counts := map[Epoch]int{EpochOld: 0, EpochHeld: 0, EpochNew: 0}
	for _, event := range s.state.Events {
		counts[event.Epoch]++
	}
	return counts
}

func (s *MemoryStore) Corrupt() { s.mu.Lock(); s.corrupt = true; s.mu.Unlock() }
