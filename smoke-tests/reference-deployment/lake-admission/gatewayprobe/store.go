// SPDX-License-Identifier: Apache-2.0
package gatewayprobe

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"

	"go.etcd.io/bbolt"
)

const (
	Capability = "io.clicksec.lifecycle.v1"
	stateKey   = "state"
)

var stateBucket = []byte("clicksec-lifecycle")

type Hook string

const (
	BeforeSwitch        Hook = "before-switch"
	DuringSwitch        Hook = "during-switch"
	AfterDurableReceipt Hook = "after-durable-receipt"
)

type Envelope struct {
	TeamID          string `json:"teamId"`
	PipelineID      string `json:"pipelineId"`
	GatewaySequence uint64 `json:"gatewaySequence"`
	FenceEpoch      uint64 `json:"fenceEpoch"`
	SourceRevision  string `json:"sourceRevision"`
	RawOTLP         []byte `json:"rawOtlp"`
}

type SinkReceipt struct {
	Sequence uint64 `json:"sequence"`
	Status   string `json:"status"`
	Attempts uint32 `json:"attempts"`
}

type SwitchReceipt struct {
	Incarnation     string `json:"incarnation"`
	FenceEpoch      uint64 `json:"fenceEpoch"`
	PriorRevision   string `json:"priorRevision"`
	LastOldSequence uint64 `json:"lastOldSequence"`
}

type State struct {
	TeamID          string                 `json:"teamId"`
	PipelineID      string                 `json:"pipelineId"`
	Incarnation     string                 `json:"incarnation"`
	ActiveRevision  string                 `json:"activeRevision"`
	Candidate       string                 `json:"candidateRevision,omitempty"`
	FenceEpoch      uint64                 `json:"fenceEpoch"`
	NextSequence    uint64                 `json:"nextSequence"`
	Holding         bool                   `json:"holding"`
	Held            []Envelope             `json:"held"`
	Receipts        map[string]SinkReceipt `json:"sinkReceipts"`
	SwitchReceipt   *SwitchReceipt         `json:"switchReceipt,omitempty"`
}

type Store struct {
	db *bbolt.DB
	mu sync.Mutex
}

func Open(path string, initial State) (*Store, error) {
	db, err := bbolt.Open(path, 0o600, nil)
	if err != nil {
		return nil, err
	}
	s := &Store{db: db}
	err = db.Update(func(tx *bbolt.Tx) error {
		bucket, createErr := tx.CreateBucketIfNotExists(stateBucket)
		if createErr != nil {
			return createErr
		}
		if bucket.Get([]byte(stateKey)) != nil {
			return nil
		}
		if initial.Receipts == nil {
			initial.Receipts = map[string]SinkReceipt{}
		}
		return putState(bucket, initial)
	})
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) Load() (State, error) {
	var result State
	err := s.db.View(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket(stateBucket)
		if bucket == nil {
			return errors.New("state bucket missing")
		}
		return json.Unmarshal(bucket.Get([]byte(stateKey)), &result)
	})
	return result, err
}

func (s *Store) Ingest(teamID, pipelineID string, raw []byte, sinks ...string) (Envelope, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var envelope Envelope
	classification := "old"
	err := s.db.Update(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket(stateBucket)
		state, err := getState(bucket)
		if err != nil {
			return err
		}
		if state.TeamID != teamID || state.PipelineID != pipelineID {
			return errors.New("tenant or pipeline mismatch")
		}
		state.NextSequence++
		envelope = Envelope{
			TeamID: teamID, PipelineID: pipelineID,
			GatewaySequence: state.NextSequence, FenceEpoch: state.FenceEpoch,
			SourceRevision: state.ActiveRevision, RawOTLP: append([]byte(nil), raw...),
		}
		if state.Holding {
			classification = "held"
			state.Held = append(state.Held, envelope)
		} else {
			for _, sink := range sinks {
				state.Receipts[sink] = SinkReceipt{Sequence: state.NextSequence, Status: "durable-retry", Attempts: 1}
			}
		}
		return putState(bucket, state)
	})
	return envelope, classification, err
}

func (s *Store) Switch(candidate string, fenceEpoch uint64, hook func(Hook) error) (SwitchReceipt, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if hook != nil {
		if err := hook(BeforeSwitch); err != nil {
			return SwitchReceipt{}, err
		}
	}
	var receipt SwitchReceipt
	err := s.db.Update(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket(stateBucket)
		state, loadErr := getState(bucket)
		if loadErr != nil {
			return loadErr
		}
		if fenceEpoch <= state.FenceEpoch || state.Holding {
			return errors.New("stale or concurrent switch")
		}
		state.Holding = true
		state.Candidate = candidate
		state.FenceEpoch = fenceEpoch
		receipt = SwitchReceipt{
			Incarnation: state.Incarnation, FenceEpoch: fenceEpoch,
			PriorRevision: state.ActiveRevision, LastOldSequence: state.NextSequence,
		}
		state.SwitchReceipt = &receipt
		if hook != nil {
			if hookErr := hook(DuringSwitch); hookErr != nil {
				return hookErr
			}
		}
		return putState(bucket, state)
	})
	if err != nil {
		return SwitchReceipt{}, err
	}
	if hook != nil {
		if err := hook(AfterDurableReceipt); err != nil {
			return receipt, err
		}
	}
	return receipt, nil
}

func getState(bucket *bbolt.Bucket) (State, error) {
	var state State
	if bucket == nil {
		return state, errors.New("state bucket missing")
	}
	if err := json.Unmarshal(bucket.Get([]byte(stateKey)), &state); err != nil {
		return state, fmt.Errorf("decode lifecycle state: %w", err)
	}
	return state, nil
}

func putState(bucket *bbolt.Bucket, state State) error {
	encoded, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return bucket.Put([]byte(stateKey), encoded)
}
