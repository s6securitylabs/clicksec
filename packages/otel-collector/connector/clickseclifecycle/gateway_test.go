package clickseclifecycle

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/open-telemetry/opamp-go/protobufs"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

type failOnceStore struct {
	*MemoryStore
	failNext bool
}

func (s *failOnceStore) Commit(ctx context.Context, state gatewayState) error {
	if s.failNext {
		s.failNext = false
		return errors.New("injected commit failure")
	}
	return s.MemoryStore.Commit(ctx, state)
}

func TestFailedSwitchCommitCannotBecomeAnAcknowledgedReceipt(t *testing.T) {
	store := &failOnceStore{MemoryStore: NewMemoryStore()}
	gateway, err := NewGateway(store, Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	store.failNext = true
	command := SwitchCommand{CommandID: "command-1", FenceEpoch: 7, PriorRevision: 4}
	if _, err := gateway.Switch(context.Background(), command); err == nil {
		t.Fatal("switch unexpectedly succeeded when durable commit failed")
	}
	if receipt, found := gateway.Lookup(command.CommandID); found {
		t.Fatalf("failed commit became an in-memory receipt: %#v", receipt)
	}
	receipt, err := gateway.Switch(context.Background(), command)
	if err != nil {
		t.Fatal(err)
	}
	if persisted, found := store.Receipt(command.CommandID); !found || persisted != receipt {
		t.Fatalf("retry was not durably committed: persisted=%#v found=%v", persisted, found)
	}
}

func TestFailedEventCommitDoesNotConsumeSequence(t *testing.T) {
	store := &failOnceStore{MemoryStore: NewMemoryStore()}
	gateway, err := NewGateway(store, Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	store.failNext = true
	if _, err := gateway.AcceptDurable(context.Background(), event(1)); err == nil {
		t.Fatal("event unexpectedly succeeded when durable commit failed")
	}
	accepted, err := gateway.AcceptDurable(context.Background(), event(2))
	if err != nil {
		t.Fatal(err)
	}
	if accepted.Sequence != 1 {
		t.Fatalf("failed commit consumed sequence: got %d", accepted.Sequence)
	}
}

func TestGatewayRetriesSamePendingEventIdempotently(t *testing.T) {
	store := NewMemoryStore()
	gateway, err := NewGateway(
		store,
		Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"},
		NoHooks(),
		GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 1024},
	)
	if err != nil {
		t.Fatal(err)
	}
	retry := Event{EventID: strings.Repeat("a", 64), RawOTLP: []byte("same-neutral-event")}
	first, err := gateway.AcceptDurable(context.Background(), retry)
	if err != nil {
		t.Fatal(err)
	}
	second, err := gateway.AcceptDurable(context.Background(), retry)
	if err != nil {
		t.Fatal(err)
	}
	if second.Sequence != first.Sequence {
		t.Fatalf("retry consumed a second sequence: first=%d second=%d", first.Sequence, second.Sequence)
	}
	if pending := gateway.Pending([]string{"primary"}); len(pending) != 1 {
		t.Fatalf("retry created duplicate durable raw records: %#v", pending)
	}
}

func TestGatewayRejectsPendingEventIdentityCollision(t *testing.T) {
	gateway, err := NewGateway(
		NewMemoryStore(),
		Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"},
		NoHooks(),
	)
	if err != nil {
		t.Fatal(err)
	}
	eventID := strings.Repeat("a", 64)
	if _, err := gateway.AcceptDurable(context.Background(), Event{EventID: eventID, RawOTLP: []byte("first")}); err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.AcceptDurable(context.Background(), Event{EventID: eventID, RawOTLP: []byte("different")}); err == nil {
		t.Fatal("same identity accepted with different neutral bytes")
	}
}

func TestGatewayBoundsAndPrunesTerminalRawEvents(t *testing.T) {
	store := NewMemoryStore()
	gateway, err := NewGateway(
		store,
		Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"},
		NoHooks(),
		GatewayLimits{RequiredSinks: []string{"primary", "archive"}, MaxPendingEvents: 2, MaxPendingBytes: 32},
	)
	if err != nil {
		t.Fatal(err)
	}
	first, err := gateway.AcceptDurable(context.Background(), Event{EventID: strings.Repeat("a", 64), RawOTLP: []byte("first")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.AcceptDurable(context.Background(), Event{EventID: strings.Repeat("b", 64), RawOTLP: []byte("second")}); err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.AcceptDurable(context.Background(), Event{EventID: strings.Repeat("c", 64), RawOTLP: []byte("third")}); err == nil {
		t.Fatal("bounded gateway accepted more than its durable event limit")
	}
	if err := gateway.MarkTerminal(context.Background(), first.Sequence, []string{"primary"}); err != nil {
		t.Fatal(err)
	}
	state, _, err := store.Load(context.Background())
	if err != nil || len(state.Events) != 2 {
		t.Fatalf("partially delivered raw event was pruned: events=%d err=%v", len(state.Events), err)
	}
	if err := gateway.MarkTerminal(context.Background(), first.Sequence, []string{"archive"}); err != nil {
		t.Fatal(err)
	}
	state, _, err = store.Load(context.Background())
	if err != nil || len(state.Events) != 1 || state.Events[0].Sequence == first.Sequence {
		t.Fatalf("fully terminal raw event was not pruned: %#v err=%v", state.Events, err)
	}
	third, err := gateway.AcceptDurable(context.Background(), Event{EventID: strings.Repeat("c", 64), RawOTLP: []byte("third")})
	if err != nil || third.Sequence != 3 {
		t.Fatalf("pruned capacity was not reusable: %#v err=%v", third, err)
	}
	restarted, err := NewGateway(
		store,
		Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"},
		NoHooks(),
		GatewayLimits{RequiredSinks: []string{"primary", "archive"}, MaxPendingEvents: 2, MaxPendingBytes: 32},
	)
	if err != nil {
		t.Fatal(err)
	}
	if pending := restarted.Pending([]string{"primary", "archive"}); len(pending) != 2 {
		t.Fatalf("restart lost bounded pending records: %#v", pending)
	}
}

func TestGatewayRejectsRawBytesBeyondItsDurableLimit(t *testing.T) {
	gateway, err := NewGateway(
		NewMemoryStore(),
		Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"},
		NoHooks(),
		GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: 10, MaxPendingBytes: 4},
	)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.AcceptDurable(context.Background(), Event{EventID: strings.Repeat("a", 64), RawOTLP: []byte("12345")}); err == nil {
		t.Fatal("gateway accepted a raw envelope beyond its durable byte limit")
	}
}

func TestGatewayRejectsMalformedCanonicalIdentity(t *testing.T) {
	gateway, err := NewGateway(
		NewMemoryStore(),
		Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"},
		NoHooks(),
	)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.AcceptDurable(context.Background(), Event{EventID: strings.Repeat("z", 64), RawOTLP: []byte("neutral")}); err == nil {
		t.Fatal("gateway accepted a malformed canonical event identity")
	}
}

func TestFailedActivationAndTerminalCommitsDoNotMutateLiveState(t *testing.T) {
	store := &failOnceStore{MemoryStore: NewMemoryStore()}
	gateway, err := NewGateway(store, Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := gateway.AcceptDurable(context.Background(), event(1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.Switch(context.Background(), SwitchCommand{CommandID: "command-1", FenceEpoch: 7, PriorRevision: 4}); err != nil {
		t.Fatal(err)
	}
	store.failNext = true
	if err := gateway.ActivateCandidate(context.Background(), 7); err == nil {
		t.Fatal("activation unexpectedly succeeded when durable commit failed")
	}
	if pending := gateway.Pending([]string{"primary"}); len(pending) != 1 || pending[0].Sequence != accepted.Sequence {
		t.Fatalf("failed activation changed held-delivery visibility: %#v", pending)
	}
	if err := gateway.ActivateCandidate(context.Background(), 7); err != nil {
		t.Fatal(err)
	}
	store.failNext = true
	if err := gateway.MarkTerminal(context.Background(), accepted.Sequence, []string{"primary"}); err == nil {
		t.Fatal("terminal receipt unexpectedly succeeded when durable commit failed")
	}
	if pending := gateway.Pending([]string{"primary"}); len(pending) != 1 {
		t.Fatalf("failed terminal commit hid pending delivery: %#v", pending)
	}
}

func TestDeliveryReceiptExistsOnlyAfterEverySavedItemIsTerminal(t *testing.T) {
	store := NewMemoryStore()
	owner := Owner{TeamID: "0123456789abcdef01234567", PipelineID: "1123456789abcdef01234567", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	gateway, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := gateway.AcceptDurable(context.Background(), event(1))
	if err != nil {
		t.Fatal(err)
	}
	command := SwitchCommand{CommandID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", OperationID: "2123456789abcdef01234567", FenceEpoch: 7, PriorRevision: 4}
	if _, err := gateway.Switch(context.Background(), command); err != nil {
		t.Fatal(err)
	}
	if err := gateway.ActivateRevision(context.Background(), 5); err != nil {
		t.Fatal(err)
	}
	if _, _, _, found, err := gateway.DeliveryReceipt(context.Background(), 5, []string{"primary"}); err != nil || found {
		t.Fatalf("receipt existed before terminal delivery: found=%v err=%v", found, err)
	}
	if err := gateway.MarkTerminal(context.Background(), accepted.Sequence, []string{"primary"}); err != nil {
		t.Fatal(err)
	}
	receipt, through, durableAt, found, err := gateway.DeliveryReceipt(context.Background(), 5, []string{"primary"})
	if err != nil || !found {
		t.Fatalf("terminal delivery receipt missing: found=%v err=%v", found, err)
	}
	time.Sleep(time.Millisecond)
	_, replayedThrough, replayedDurableAt, replayed, err := gateway.DeliveryReceipt(context.Background(), 5, []string{"primary"})
	if err != nil || !replayed || replayedThrough != through || replayedDurableAt != durableAt {
		t.Fatalf("delivery receipt did not replay exact durable bytes: through=%d/%d time=%q/%q found=%v err=%v", through, replayedThrough, durableAt, replayedDurableAt, replayed, err)
	}
	if receipt.OperationID != command.OperationID || through != accepted.Sequence {
		t.Fatalf("wrong terminal boundary: receipt=%#v through=%d", receipt, through)
	}
	data, err := encodeDeliveryReceipt(lifecycleDeliveryReceipt{
		Version: 1, CommandID: receipt.CommandID, TeamID: owner.TeamID,
		PipelineID: owner.PipelineID, OperationID: receipt.OperationID,
		GatewayID: owner.GatewayID, Incarnation: owner.Incarnation,
		Revision: 5, TerminalThroughSequence: through,
		Sinks: []string{"primary"}, DurableAt: durableAt,
	})
	if err != nil || len(data) == 0 {
		t.Fatalf("delivery receipt did not encode: bytes=%d err=%v", len(data), err)
	}
}

func TestAtomicSwitchPartitionsEverySequenceAndPersistsReceipt(t *testing.T) {
	store := NewMemoryStore()
	hooks := NewTestHooks()
	gateway, err := NewGateway(store, Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}, hooks)
	if err != nil {
		t.Fatal(err)
	}

	if got, _ := gateway.Accept(context.Background(), event(1)); got != EpochOld {
		t.Fatalf("before switch=%s", got)
	}
	hooks.Pause(BeforeSwitch)
	hooks.Pause(DuringSwitchAfterOldClosed)
	hooks.Pause(AfterDurableReceiptBeforeAck)

	var receipt SwitchReceipt
	var switchErr error
	done := make(chan struct{})
	go func() {
		receipt, switchErr = gateway.Switch(context.Background(), SwitchCommand{CommandID: "command-1", FenceEpoch: 7, PriorRevision: 4})
		close(done)
	}()
	hooks.Wait(BeforeSwitch)
	if got, _ := gateway.Accept(context.Background(), event(2)); got != EpochOld {
		t.Fatalf("before hook=%s", got)
	}
	hooks.Release(BeforeSwitch)
	hooks.Wait(DuringSwitchAfterOldClosed)

	var during Epoch
	accepted := make(chan struct{})
	go func() { during, _ = gateway.Accept(context.Background(), event(3)); close(accepted) }()
	hooks.Release(DuringSwitchAfterOldClosed)
	hooks.Wait(AfterDurableReceiptBeforeAck)
	<-accepted
	if during != EpochHeld {
		t.Fatalf("during hook=%s", during)
	}
	if persisted, ok := store.Receipt("command-1"); !ok || persisted.LastOldSequence != 2 {
		t.Fatalf("receipt was not durable before ack: %#v", persisted)
	}
	hooks.Release(AfterDurableReceiptBeforeAck)
	<-done
	if switchErr != nil {
		t.Fatal(switchErr)
	}
	if receipt.LastOldSequence != 2 {
		t.Fatalf("last old=%d", receipt.LastOldSequence)
	}
	if got, _ := gateway.Accept(context.Background(), event(4)); got != EpochHeld {
		t.Fatalf("after switch=%s", got)
	}

	counts := store.Counts()
	if counts[EpochOld] != 2 || counts[EpochHeld] != 2 || counts[EpochNew] != 0 {
		t.Fatalf("partition=%#v", counts)
	}
}

func TestRestartLookupJoinerAndCorruptionFailClosed(t *testing.T) {
	store := NewMemoryStore()
	owner := Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	gateway, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.Accept(context.Background(), event(1)); err != nil {
		t.Fatal(err)
	}
	receipt, err := gateway.Switch(context.Background(), SwitchCommand{CommandID: "command-1", FenceEpoch: 7, PriorRevision: 4})
	if err != nil {
		t.Fatal(err)
	}
	wantIdentityHash := fmt.Sprintf("%x", sha256.Sum256([]byte(event(1).EventID)))
	if receipt.IdentityHash != wantIdentityHash {
		t.Fatalf("identity hash=%q want=%q", receipt.IdentityHash, wantIdentityHash)
	}
	restarted, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	lookedUp, ok := restarted.Lookup("command-1")
	if !ok || lookedUp != receipt {
		t.Fatalf("lookup=%#v ok=%v", lookedUp, ok)
	}
	if _, err := NewGateway(store, Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-new"}, NoHooks()); err == nil {
		t.Fatal("new incarnation was not fenced")
	}
	store.Corrupt()
	if _, err := NewGateway(store, owner, NoHooks()); err == nil {
		t.Fatal("corrupt state was accepted")
	}
}

func TestSwitchReceiptCommitsTheExactOldIdentitySet(t *testing.T) {
	store := NewMemoryStore()
	owner := Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	gateway, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{
		"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	}
	for _, id := range ids {
		if _, err := gateway.AcceptDurable(context.Background(), Event{EventID: id, RawOTLP: []byte("neutral")}); err != nil {
			t.Fatal(err)
		}
	}
	receipt, err := gateway.Switch(context.Background(), SwitchCommand{CommandID: "command-identity", FenceEpoch: 7, PriorRevision: 4})
	if err != nil {
		t.Fatal(err)
	}
	want := fmt.Sprintf("%x", sha256.Sum256([]byte(ids[1]+"\x00"+ids[0])))
	if receipt.LastOldSequence != 2 || receipt.IdentityHash != want {
		t.Fatalf("receipt does not bind the old identity set: %#v", receipt)
	}
	restarted, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	persisted, ok := restarted.Lookup("command-identity")
	if !ok || persisted.IdentityHash != want {
		t.Fatalf("restart lost identity commitment: %#v ok=%v", persisted, ok)
	}
}

func TestRestartRejectsAnIncompleteOldIdentitySet(t *testing.T) {
	store := NewMemoryStore()
	owner := Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	gateway, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.AcceptDurable(context.Background(), event(1)); err != nil {
		t.Fatal(err)
	}
	store.mu.Lock()
	store.state.OldEventIDs = nil
	store.mu.Unlock()
	if _, err := NewGateway(store, owner, NoHooks()); err == nil {
		t.Fatal("restart accepted an incomplete old identity set")
	}
}

func TestConcurrentInputHasExactlyOneOwner(t *testing.T) {
	store := NewMemoryStore()
	gateway, err := NewGateway(store, Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	var wait sync.WaitGroup
	for i := 1; i <= 100; i++ {
		wait.Add(1)
		go func(sequence uint64) { defer wait.Done(); _, _ = gateway.Accept(context.Background(), event(sequence)) }(uint64(i))
	}
	wait.Wait()
	counts := store.Counts()
	if counts[EpochOld]+counts[EpochHeld]+counts[EpochNew] != 100 {
		t.Fatalf("partition=%#v", counts)
	}
}

func TestLifecycleCustomMessageSwitchesAndReturnsDurableReceipt(t *testing.T) {
	owner := Owner{TeamID: "0123456789abcdef01234567", PipelineID: "1123456789abcdef01234567", GatewayID: "gateway-a", Incarnation: "incarnation-1"}
	store := NewMemoryStore()
	gateway, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.Accept(context.Background(), Event{EventID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", RawOTLP: []byte("neutral")}); err != nil {
		t.Fatal(err)
	}
	command := lifecycleInstruction{
		CommandID: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		TeamID:    owner.TeamID, PipelineID: owner.PipelineID, OperationID: "2123456789abcdef01234567",
		GatewayID: owner.GatewayID, Incarnation: owner.Incarnation, FenceEpoch: 8, PriorRevision: 3,
	}
	encoded, err := encodeLifecycleInstruction(command)
	if err != nil {
		t.Fatal(err)
	}
	reply, err := processLifecycleMessage(context.Background(), gateway, owner, 3, &protobufs.CustomMessage{
		Capability: lifecycleCapability, Type: switchInstructionType, Data: encoded,
	})
	if err != nil {
		t.Fatal(err)
	}
	if reply.Capability != lifecycleCapability || reply.Type != switchReceiptType {
		t.Fatalf("unexpected custom reply: %#v", reply)
	}
	receipt, err := decodeLifecycleReceipt(reply.Data)
	if err != nil {
		t.Fatal(err)
	}
	if receipt.OperationID != command.OperationID || receipt.LastOldSequence != 1 || receipt.FenceEpoch != 8 || receipt.PriorRevision != 3 {
		t.Fatalf("unexpected receipt: %#v", receipt)
	}
	if _, found := gateway.Lookup(command.CommandID); !found {
		t.Fatal("receipt was acknowledged before durable lookup was possible")
	}
	time.Sleep(time.Millisecond)
	replayed, err := processLifecycleMessage(context.Background(), gateway, owner, 3, &protobufs.CustomMessage{
		Capability: lifecycleCapability, Type: switchInstructionType, Data: encoded,
	})
	if err != nil {
		t.Fatal(err)
	}
	if string(replayed.Data) != string(reply.Data) {
		t.Fatal("durable receipt bytes changed during an exact replay")
	}
}

func TestLifecycleCustomMessageRejectsWrongOwnerAndEnvelope(t *testing.T) {
	owner := Owner{TeamID: "0123456789abcdef01234567", PipelineID: "1123456789abcdef01234567", GatewayID: "gateway-a", Incarnation: "incarnation-1"}
	gateway, err := NewGateway(NewMemoryStore(), owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	command := lifecycleInstruction{
		CommandID: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		TeamID:    owner.TeamID, PipelineID: owner.PipelineID, OperationID: "2123456789abcdef01234567",
		GatewayID: "gateway-b", Incarnation: owner.Incarnation, FenceEpoch: 8, PriorRevision: 3,
	}
	data, err := encodeLifecycleInstruction(command)
	if err != nil {
		t.Fatal(err)
	}
	for name, message := range map[string]*protobufs.CustomMessage{
		"wrong capability": {Capability: "other", Type: switchInstructionType, Data: data},
		"wrong type":       {Capability: lifecycleCapability, Type: "other", Data: data},
		"wrong owner":      {Capability: lifecycleCapability, Type: switchInstructionType, Data: data},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := processLifecycleMessage(context.Background(), gateway, owner, 3, message); err == nil {
				t.Fatal("expected fail-closed custom message rejection")
			}
		})
	}
}

func TestLifecycleCustomMessageRejectsAPriorRevisionTheGatewayIsNotRunning(t *testing.T) {
	owner := Owner{TeamID: "0123456789abcdef01234567", PipelineID: "1123456789abcdef01234567", GatewayID: "gateway-a", Incarnation: "incarnation-1"}
	gateway, err := NewGateway(NewMemoryStore(), owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	command := lifecycleInstruction{
		CommandID: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		TeamID:    owner.TeamID, PipelineID: owner.PipelineID, OperationID: "2123456789abcdef01234567",
		GatewayID: owner.GatewayID, Incarnation: owner.Incarnation, FenceEpoch: 8, PriorRevision: 3,
	}
	data, err := encodeLifecycleInstruction(command)
	if err != nil {
		t.Fatal(err)
	}
	message := &protobufs.CustomMessage{Capability: lifecycleCapability, Type: switchInstructionType, Data: data}
	if _, err := processLifecycleMessage(context.Background(), gateway, owner, 2, message); err == nil {
		t.Fatal("a stale gateway revision must not switch under a foreign prior revision")
	}
	if _, found := gateway.Lookup(command.CommandID); found {
		t.Fatal("rejected instruction must not leave a durable receipt")
	}
	if _, err := processLifecycleMessage(context.Background(), gateway, owner, 3, message); err != nil {
		t.Fatal(err)
	}
}

func TestPendingDeliveryUsesDurablePerSinkReceiptsAcrossActivationAndRestart(t *testing.T) {
	store := NewMemoryStore()
	owner := Owner{TeamID: "team-a", PipelineID: "pipeline-a", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	gateway, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.Accept(context.Background(), event(1)); err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.Accept(context.Background(), event(2)); err != nil {
		t.Fatal(err)
	}
	if err := gateway.MarkTerminal(context.Background(), 1, []string{"primary", "archive"}); err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.Switch(context.Background(), SwitchCommand{CommandID: "command-1", FenceEpoch: 7, PriorRevision: 4}); err != nil {
		t.Fatal(err)
	}
	if got, err := gateway.Accept(context.Background(), event(3)); err != nil || got != EpochHeld {
		t.Fatalf("held=%s err=%v", got, err)
	}

	pending := gateway.Pending([]string{"primary", "archive"})
	if len(pending) != 1 || pending[0].Sequence != 2 {
		t.Fatalf("held event became deliverable before activation: %#v", pending)
	}
	if err := gateway.ActivateCandidate(context.Background(), 7); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	pending = restarted.Pending([]string{"primary", "archive"})
	if len(pending) != 2 || pending[0].Sequence != 2 || pending[1].Sequence != 3 {
		t.Fatalf("restart did not preserve pending delivery: %#v", pending)
	}
	for _, item := range pending {
		if err := restarted.MarkTerminal(context.Background(), item.Sequence, []string{"primary", "archive"}); err != nil {
			t.Fatal(err)
		}
	}
	if remaining := restarted.Pending([]string{"primary", "archive"}); len(remaining) != 0 {
		t.Fatalf("terminal anchors did not close delivery: %#v", remaining)
	}
}

func event(sequence uint64) Event {
	return Event{Sequence: sequence, EventID: fmt.Sprintf("%064x", sequence), RawOTLP: []byte{1, 2, 3}}
}

func TestSwitchReceiptWaitsForEveryOldItemToReachEverySink(t *testing.T) {
	store := NewMemoryStore()
	owner := Owner{TeamID: "507f1f77bcf86cd799439011", PipelineID: "507f1f77bcf86cd799439012", GatewayID: "gateway-a", Incarnation: "incarnation-a"}
	gateway, err := NewGateway(store, owner, NoHooks())
	if err != nil {
		t.Fatal(err)
	}
	logs := plog.NewLogs()
	logs.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords().AppendEmpty().Body().SetStr("old")
	raw, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gateway.AcceptDurable(context.Background(), Event{EventID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", RawOTLP: raw}); err != nil {
		t.Fatal(err)
	}
	deliveries := 0
	next, err := consumer.NewLogs(func(context.Context, plog.Logs) error {
		deliveries++
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	connector := &logsConnector{gateway: gateway, next: next, config: Config{Revision: 1, Sinks: []string{"primary", "archive"}}}
	encoded, err := encodeLifecycleInstruction(lifecycleInstruction{
		CommandID: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		TeamID:    owner.TeamID, PipelineID: owner.PipelineID, OperationID: "507f1f77bcf86cd799439013",
		GatewayID: owner.GatewayID, Incarnation: owner.Incarnation, FenceEpoch: 7, PriorRevision: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	reply, err := connector.processCommand(context.Background(), owner, &protobufs.CustomMessage{Capability: lifecycleCapability, Type: switchInstructionType, Data: encoded})
	if err != nil {
		t.Fatal(err)
	}
	if reply == nil || deliveries != 1 {
		t.Fatalf("receipt returned before drain: reply=%v deliveries=%d", reply, deliveries)
	}
	if pending := gateway.Pending([]string{"primary", "archive"}); len(pending) != 0 {
		t.Fatalf("receipt returned with old delivery pending: %#v", pending)
	}
}
