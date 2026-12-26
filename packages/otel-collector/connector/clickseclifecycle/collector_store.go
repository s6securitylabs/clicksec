package clickseclifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"go.opentelemetry.io/collector/extension/xextension/storage"
)

const stateKey = "clicksec-lifecycle-state-v1"

type collectorStore struct {
	client storage.Client
	known  map[uint64]struct{}
}

func eventStorageKey(sequence uint64) string {
	return fmt.Sprintf("clicksec-lifecycle-event-v1-%020d", sequence)
}

func (s *collectorStore) Load(ctx context.Context) (gatewayState, bool, error) {
	bytes, err := s.client.Get(ctx, stateKey)
	if err != nil || bytes == nil {
		return gatewayState{}, false, err
	}
	var state gatewayState
	if err := json.Unmarshal(bytes, &state); err != nil {
		return gatewayState{}, false, errors.New("decode lifecycle state")
	}
	operations := make([]*storage.Operation, 0, len(state.Events))
	for _, event := range state.Events {
		operations = append(operations, storage.GetOperation(eventStorageKey(event.Sequence)))
	}
	if err := s.client.Batch(ctx, operations...); err != nil {
		return gatewayState{}, false, err
	}
	s.known = make(map[uint64]struct{}, len(state.Events))
	for index := range state.Events {
		if len(operations[index].Value) == 0 {
			return gatewayState{}, false, errors.New("durable lifecycle event is missing")
		}
		state.Events[index].RawOTLP = append([]byte(nil), operations[index].Value...)
		s.known[state.Events[index].Sequence] = struct{}{}
	}
	return state, true, nil
}

func (s *collectorStore) Commit(ctx context.Context, state gatewayState) error {
	bytes, err := json.Marshal(state)
	if err != nil {
		return err
	}
	operations := []*storage.Operation{storage.SetOperation(stateKey, bytes)}
	retained := make(map[uint64]struct{}, len(state.Events))
	for _, event := range state.Events {
		retained[event.Sequence] = struct{}{}
		if _, exists := s.known[event.Sequence]; !exists {
			operations = append(
				operations,
				storage.SetOperation(eventStorageKey(event.Sequence), event.RawOTLP),
			)
		}
	}
	for sequence := range s.known {
		if _, exists := retained[sequence]; !exists {
			operations = append(
				operations,
				storage.DeleteOperation(eventStorageKey(sequence)),
			)
		}
	}
	if err := s.client.Batch(ctx, operations...); err != nil {
		return err
	}
	s.known = retained
	return nil
}
