package clickseclifecycle

import (
	"context"
	"testing"

	"go.opentelemetry.io/collector/extension/xextension/storage"
)

type recordingStorageClient struct {
	values  map[string][]byte
	batches [][]*storage.Operation
}

func newRecordingStorageClient() *recordingStorageClient {
	return &recordingStorageClient{values: map[string][]byte{}}
}

func (c *recordingStorageClient) Get(_ context.Context, key string) ([]byte, error) {
	return append([]byte(nil), c.values[key]...), nil
}

func (c *recordingStorageClient) Set(ctx context.Context, key string, value []byte) error {
	return c.Batch(ctx, storage.SetOperation(key, value))
}

func (c *recordingStorageClient) Delete(ctx context.Context, key string) error {
	return c.Batch(ctx, storage.DeleteOperation(key))
}

func (c *recordingStorageClient) Batch(_ context.Context, operations ...*storage.Operation) error {
	batch := make([]*storage.Operation, 0, len(operations))
	for _, operation := range operations {
		copyOperation := *operation
		copyOperation.Value = append([]byte(nil), operation.Value...)
		batch = append(batch, &copyOperation)
		switch operation.Type {
		case storage.Get:
			operation.Value = append([]byte(nil), c.values[operation.Key]...)
		case storage.Set:
			c.values[operation.Key] = append([]byte(nil), operation.Value...)
		case storage.Delete:
			delete(c.values, operation.Key)
		}
	}
	c.batches = append(c.batches, batch)
	return nil
}

func (c *recordingStorageClient) Close(context.Context) error { return nil }

func TestCollectorStoreSeparatesRawEventsAndDeletesTerminalBytes(t *testing.T) {
	ctx := context.Background()
	client := newRecordingStorageClient()
	store := &collectorStore{client: client}
	state := gatewayState{
		Version: 1,
		Owner:   Owner{TeamID: "team", PipelineID: "pipe", GatewayID: "gateway", Incarnation: "one"},
		Events: []storedEvent{{
			Sequence: 1,
			EventID:  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			RawOTLP:  []byte("raw-secret-payload"),
			Epoch:    EpochOld,
		}},
		Receipts:         map[string]SwitchReceipt{},
		DeliveryReceipts: map[uint64]deliveryAnchor{},
	}

	if err := store.Commit(ctx, state); err != nil {
		t.Fatal(err)
	}
	if string(client.values[stateKey]) == "" || string(client.values[stateKey]) == "raw-secret-payload" {
		t.Fatal("compact state record was not written")
	}
	if containsBytes(client.values[stateKey], []byte("raw-secret-payload")) {
		t.Fatal("compact state rewrote raw event bytes")
	}
	rawKey := eventStorageKey(1)
	if string(client.values[rawKey]) != "raw-secret-payload" {
		t.Fatal("immutable raw event record is missing")
	}

	loaded, found, err := store.Load(ctx)
	if err != nil || !found || string(loaded.Events[0].RawOTLP) != "raw-secret-payload" {
		t.Fatalf("split event did not survive reload: found=%v err=%v", found, err)
	}
	loaded.Events = nil
	if err := store.Commit(ctx, loaded); err != nil {
		t.Fatal(err)
	}
	if _, found := client.values[rawKey]; found {
		t.Fatal("terminal raw event was not deleted atomically")
	}
	last := client.batches[len(client.batches)-1]
	if len(last) != 2 || last[0].Key != stateKey || last[1].Type != storage.Delete {
		t.Fatalf("state and raw delete were not one batch: %#v", last)
	}
}

func containsBytes(value, needle []byte) bool {
	for start := 0; start+len(needle) <= len(value); start++ {
		matched := true
		for index := range needle {
			if value[start+index] != needle[index] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}
