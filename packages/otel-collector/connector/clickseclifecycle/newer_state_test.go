package clickseclifecycle

import (
	"context"
	"testing"
)

// Older releases had connectors that saved versions 5 to 13 of this state. They
// have been removed. Their records must be refused and left as they are, not
// read as ordinary ones and dropped.
func TestStateFromRemovedConnectorsIsRefusedAndKept(t *testing.T) {
	owner := Owner{TeamID: "team", PipelineID: "pipeline", GatewayID: "gateway", Incarnation: "one"}
	for version := uint8(5); version <= 13; version++ {
		store := NewMemoryStore()
		saved := gatewayState{Version: version, Owner: owner, Mode: EpochOld, Receipts: map[string]SwitchReceipt{}, NextSequence: 1, Events: []storedEvent{{Sequence: 1, RawOTLP: []byte("saved")}}}
		if err := store.Commit(context.Background(), saved); err != nil {
			t.Fatal(err)
		}
		if _, err := NewGateway(store, owner, NoHooks()); err == nil {
			t.Fatalf("version %d was accepted", version)
		}
		kept, found, err := store.Load(context.Background())
		if err != nil || !found || kept.Version != version || len(kept.Events) != 1 || string(kept.Events[0].RawOTLP) != "saved" {
			t.Fatalf("version %d was changed: found=%v err=%v state=%+v", version, found, err, kept)
		}
	}
	// Versions 1 to 4 are the ordinary ones and must still load.
	for version := uint8(1); version <= 4; version++ {
		store := NewMemoryStore()
		if err := store.Commit(context.Background(), gatewayState{Version: version, Owner: owner, Mode: EpochOld, Receipts: map[string]SwitchReceipt{}}); err != nil {
			t.Fatal(err)
		}
		if _, err := NewGateway(store, owner, NoHooks()); err != nil {
			t.Fatalf("version %d was refused: %v", version, err)
		}
	}
}
